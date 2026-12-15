const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const POLLS_FILE = path.join(DATA_DIR, 'polls.json');

function ensureStoreFile() {
    if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (!fs.existsSync(POLLS_FILE)) {
        fs.writeFileSync(POLLS_FILE, JSON.stringify({ polls: [] }, null, 2), 'utf8');
    }
}

function readData() {
    ensureStoreFile();
    try {
        const raw = fs.readFileSync(POLLS_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed.polls) ? parsed : { polls: [] };
    } catch (error) {
        console.error('Error leyendo data/polls.json, iniciando respaldo:', error);
        return { polls: [] };
    }
}

function writeData(data) {
    ensureStoreFile();
    const tmpFile = `${POLLS_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpFile, POLLS_FILE);
}

function generateId() {
    return crypto.randomBytes(5).toString('hex');
}

function listPolls() {
    const { polls } = readData();
    return polls.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

function getPoll(pollId) {
    const { polls } = readData();
    return polls.find(p => p.id === pollId) || null;
}

function createPoll({ title, description = '', guildId, guildName = '', channelId, channelName = '', roleId = null, roleName = null, maxSelections = 1, uiMode = 'select', options }) {
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) {
        throw new Error('El título de la encuesta es obligatorio.');
    }

    if (!Array.isArray(options) || options.length < 2 || options.length > 25) {
        throw new Error('La encuesta debe tener entre 2 y 25 opciones.');
    }

    const normalizedOptions = options.map((opt, idx) => {
        const text = typeof opt === 'string' ? opt.trim() : String(opt?.text || '').trim();
        if (!text) {
            throw new Error(`La opción #${idx + 1} está vacía.`);
        }
        return {
            id: String(idx),
            index: idx + 1,
            text
        };
    });

    const clampedMax = Math.max(1, Math.min(Number(maxSelections) || 1, normalizedOptions.length));
    const resolvedUiMode = clampedMax > 1 ? 'select' : (uiMode === 'buttons' ? 'buttons' : 'select');

    const poll = {
        id: generateId(),
        title: cleanTitle,
        description: String(description || '').trim(),
        guildId: String(guildId || ''),
        guildName: String(guildName || ''),
        channelId: String(channelId || ''),
        channelName: String(channelName || ''),
        roleId: roleId ? String(roleId) : null,
        roleName: roleName ? String(roleName) : null,
        maxSelections: clampedMax,
        uiMode: resolvedUiMode,
        options: normalizedOptions,
        status: 'draft', // 'draft' | 'open' | 'closed'
        messageId: null,
        votes: {}, // { [userId]: { userId, username, displayName, avatarUrl, optionIds: string[], updatedAt } }
        createdAt: new Date().toISOString(),
        publishedAt: null,
        closedAt: null,
        revealedAt: null
    };

    const data = readData();
    data.polls.push(poll);
    writeData(data);
    return poll;
}

function updatePoll(pollId, updater) {
    const data = readData();
    const index = data.polls.findIndex(p => p.id === pollId);
    if (index === -1) return null;

    const updated = updater(data.polls[index]);
    if (updated) {
        data.polls[index] = updated;
    }
    writeData(data);
    return data.polls[index];
}

function updateDraftPoll(pollId, patch) {
    return updatePoll(pollId, poll => {
        if (poll.status !== 'draft') {
            throw new Error('Solo se pueden editar las opciones de una encuesta en borrador.');
        }

        if (patch.title !== undefined) {
            const cleanTitle = String(patch.title || '').trim();
            if (!cleanTitle) throw new Error('El título no puede quedar vacío.');
            poll.title = cleanTitle;
        }
        if (patch.description !== undefined) {
            poll.description = String(patch.description || '').trim();
        }
        if (patch.guildId !== undefined) poll.guildId = String(patch.guildId);
        if (patch.guildName !== undefined) poll.guildName = String(patch.guildName);
        if (patch.channelId !== undefined) poll.channelId = String(patch.channelId);
        if (patch.channelName !== undefined) poll.channelName = String(patch.channelName);
        if (patch.roleId !== undefined) poll.roleId = patch.roleId ? String(patch.roleId) : null;
        if (patch.roleName !== undefined) poll.roleName = patch.roleName ? String(patch.roleName) : null;

        if (patch.options !== undefined) {
            if (!Array.isArray(patch.options) || patch.options.length < 2 || patch.options.length > 25) {
                throw new Error('La encuesta debe tener entre 2 y 25 opciones.');
            }
            poll.options = patch.options.map((opt, idx) => {
                const text = typeof opt === 'string' ? opt.trim() : String(opt?.text || '').trim();
                if (!text) throw new Error(`La opción #${idx + 1} está vacía.`);
                return { id: String(idx), index: idx + 1, text };
            });
        }

        if (patch.maxSelections !== undefined || patch.options !== undefined) {
            const desired = patch.maxSelections !== undefined ? Number(patch.maxSelections) : poll.maxSelections;
            poll.maxSelections = Math.max(1, Math.min(desired || 1, poll.options.length));
        }

        if (patch.uiMode !== undefined || poll.maxSelections > 1) {
            const desiredMode = patch.uiMode !== undefined ? patch.uiMode : poll.uiMode;
            poll.uiMode = poll.maxSelections > 1 ? 'select' : (desiredMode === 'buttons' ? 'buttons' : 'select');
        }

        return poll;
    });
}

function recordVote(pollId, { userId, username, displayName, avatarUrl, optionIds }) {
    let previousOptionIds = null;
    const updatedPoll = updatePoll(pollId, poll => {
        if (poll.status !== 'open') {
            throw new Error('Esta encuesta ya está cerrada.');
        }

        const validIds = new Set(poll.options.map(o => o.id));
        const uniqueSelected = [...new Set(optionIds.map(String))].filter(id => validIds.has(id));

        if (uniqueSelected.length === 0) {
            throw new Error('Selección inválida.');
        }
        if (uniqueSelected.length > poll.maxSelections) {
            throw new Error(`Solo puedes elegir hasta ${poll.maxSelections} opción(es).`);
        }

        if (poll.votes[userId]) {
            previousOptionIds = poll.votes[userId].optionIds;
        }

        poll.votes[userId] = {
            userId: String(userId),
            username: String(username || ''),
            displayName: String(displayName || username || userId),
            avatarUrl: avatarUrl || null,
            optionIds: uniqueSelected,
            updatedAt: new Date().toISOString()
        };

        return poll;
    });

    return { poll: updatedPoll, hadPreviousVote: Boolean(previousOptionIds), previousOptionIds };
}

function deletePoll(pollId) {
    const data = readData();
    const index = data.polls.findIndex(p => p.id === pollId);
    if (index === -1) return null;
    const [removed] = data.polls.splice(index, 1);
    writeData(data);
    return removed;
}

module.exports = {
    listPolls,
    getPoll,
    createPoll,
    updatePoll,
    updateDraftPoll,
    recordVote,
    deletePoll
};
