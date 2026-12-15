const express = require('express');
const path = require('path');
const pollStore = require('./pollStore');
const pollDiscord = require('./pollDiscord');

const LOCAL_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function isLocalRequest(req) {
    const remoteIp = req.socket?.remoteAddress || '';
    const forwarded = req.headers['x-forwarded-for'];
    return LOCAL_IPS.has(remoteIp) && !forwarded;
}

function requireLocalHudAccess(req, res, next) {
    const configuredToken = process.env.HUD_TOKEN;
    if (configuredToken) {
        const sentToken = req.headers['x-hud-token'] || req.query.token;
        if (sentToken === configuredToken) return next();
    }

    if (isLocalRequest(req)) {
        return next();
    }

    return res.status(403).json({
        error: 'Acceso bloqueado: el HUD de Benito solo está disponible desde localhost en tu PC.'
    });
}

function escapeCsv(val) {
    return `"${String(val ?? '').replace(/"/g, '""')}"`;
}

function buildPollCsv(details) {
    const lines = [];
    lines.push('SECCION,NUMERO_OPCION,FRASE_O_NOMBRE,USUARIO_DISCORD,VOTOS_O_SELECCION,PORCENTAJE_O_FECHA');

    for (const opt of details.optionResults) {
        lines.push([
            escapeCsv('RESULTADO_OPCION'),
            escapeCsv(opt.index),
            escapeCsv(opt.text),
            escapeCsv(''),
            escapeCsv(opt.count),
            escapeCsv(`${opt.percentage}%`)
        ].join(','));
    }

    for (const voter of details.voted) {
        const picked = voter.choices.map(c => `#${c.index}: ${c.text}`).join(' | ');
        lines.push([
            escapeCsv('YA_VOTO'),
            escapeCsv(''),
            escapeCsv(voter.displayName),
            escapeCsv(`@${voter.username}`),
            escapeCsv(picked),
            escapeCsv(voter.updatedAt)
        ].join(','));
    }

    for (const member of details.missing) {
        lines.push([
            escapeCsv('FALTA_POR_VOTAR'),
            escapeCsv(''),
            escapeCsv(member.displayName),
            escapeCsv(`@${member.username}`),
            escapeCsv('SIN VOTO'),
            escapeCsv('')
        ].join(','));
    }

    return '\uFEFF' + lines.join('\n');
}

function registerHudRoutes(app, client) {
    const publicDir = path.join(__dirname, '..', 'public');

    app.get('/hud', requireLocalHudAccess, (req, res) => {
        res.sendFile(path.join(publicDir, 'hud.html'));
    });

    app.use('/hud-static', requireLocalHudAccess, express.static(publicDir));

    const api = express.Router();
    api.use(requireLocalHudAccess);
    api.use(express.json({ limit: '1mb' }));

    api.get('/status', (req, res) => {
        const isReady = client.isReady();
        const guilds = isReady
            ? [...client.guilds.cache.values()].map(g => ({
                id: g.id,
                name: g.name,
                memberCount: g.memberCount
            }))
            : [];

        res.json({
            ready: isReady,
            botTag: isReady ? client.user.tag : null,
            guilds
        });
    });

    api.get('/guilds/:guildId/meta', async (req, res) => {
        try {
            if (!client.isReady()) {
                return res.status(503).json({ error: 'El bot aún se está conectando a Discord.' });
            }
            const meta = await pollDiscord.listGuildMetadata(client, req.params.guildId);
            res.json(meta);
        } catch (err) {
            res.status(400).json({ error: err.message });
        }
    });

    api.get('/polls', (req, res) => {
        const polls = pollStore.listPolls().map(p => ({
            id: p.id,
            title: p.title,
            description: p.description,
            guildId: p.guildId,
            guildName: p.guildName,
            channelId: p.channelId,
            channelName: p.channelName,
            roleId: p.roleId,
            roleName: p.roleName,
            maxSelections: p.maxSelections,
            optionsCount: p.options.length,
            totalVoters: Object.keys(p.votes || {}).length,
            status: p.status,
            createdAt: p.createdAt,
            publishedAt: p.publishedAt,
            closedAt: p.closedAt,
            revealedAt: p.revealedAt
        }));
        res.json({ polls });
    });

    api.get('/polls/:pollId', async (req, res) => {
        try {
            const poll = pollStore.getPoll(req.params.pollId);
            if (!poll) return res.status(404).json({ error: 'Encuesta no encontrada.' });

            const forceRefresh = req.query.refresh === '1';
            const details = await pollDiscord.getPollDetailsWithMembers(client, poll, { forceRefresh });
            res.json(details);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    api.get('/polls/:pollId/export.csv', async (req, res) => {
        try {
            const poll = pollStore.getPoll(req.params.pollId);
            if (!poll) return res.status(404).json({ error: 'Encuesta no encontrada.' });

            const details = await pollDiscord.getPollDetailsWithMembers(client, poll);
            const csv = buildPollCsv(details);
            const safeTitle = poll.title.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40) || poll.id;

            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="encuesta_${safeTitle}.csv"`);
            res.send(csv);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    api.post('/polls', async (req, res) => {
        try {
            const {
                title,
                description,
                guildId,
                channelId,
                roleId,
                maxSelections,
                uiMode,
                options,
                publishNow
            } = req.body || {};

            if (!guildId || !channelId) {
                return res.status(400).json({ error: 'Debes seleccionar un servidor y un canal.' });
            }

            const guild = client.guilds.cache.get(guildId);
            const channel = guild?.channels.cache.get(channelId);
            const role = roleId && guild ? guild.roles.cache.get(roleId) : null;

            let poll = pollStore.createPoll({
                title,
                description,
                guildId,
                guildName: guild?.name || '',
                channelId,
                channelName: channel?.name || '',
                roleId: roleId || null,
                roleName: role?.name || null,
                maxSelections,
                uiMode,
                options
            });

            if (publishNow) {
                poll = await pollDiscord.publishPollToDiscord(client, poll.id);
            }

            res.status(201).json({ poll });
        } catch (err) {
            res.status(400).json({ error: err.message });
        }
    });

    api.put('/polls/:pollId', (req, res) => {
        try {
            const { guildId, channelId, roleId } = req.body || {};
            const guild = guildId ? client.guilds.cache.get(guildId) : null;
            const channel = guild && channelId ? guild.channels.cache.get(channelId) : null;
            const role = guild && roleId ? guild.roles.cache.get(roleId) : null;

            const patch = { ...req.body };
            if (guild) patch.guildName = guild.name;
            if (channel) patch.channelName = channel.name;
            if (roleId !== undefined) patch.roleName = role ? role.name : null;

            const poll = pollStore.updateDraftPoll(req.params.pollId, patch);
            if (!poll) return res.status(404).json({ error: 'Encuesta no encontrada.' });
            res.json({ poll });
        } catch (err) {
            res.status(400).json({ error: err.message });
        }
    });

    api.post('/polls/:pollId/publish', async (req, res) => {
        try {
            const poll = await pollDiscord.publishPollToDiscord(client, req.params.pollId);
            res.json({ poll });
        } catch (err) {
            res.status(400).json({ error: err.message });
        }
    });

    api.post('/polls/:pollId/close', async (req, res) => {
        try {
            const result = await pollDiscord.setPollClosedState(client, req.params.pollId, true);
            res.json(result);
        } catch (err) {
            res.status(400).json({ error: err.message });
        }
    });

    api.post('/polls/:pollId/reopen', async (req, res) => {
        try {
            const result = await pollDiscord.setPollClosedState(client, req.params.pollId, false);
            res.json(result);
        } catch (err) {
            res.status(400).json({ error: err.message });
        }
    });

    api.post('/polls/:pollId/sync-message', async (req, res) => {
        try {
            const poll = await pollDiscord.syncPollMessageInDiscord(client, req.params.pollId, {
                uiMode: req.body?.uiMode
            });
            res.json({ poll });
        } catch (err) {
            res.status(400).json({ error: err.message });
        }
    });

    api.post('/polls/:pollId/reveal', async (req, res) => {
        try {
            const poll = await pollDiscord.revealPollResultsInDiscord(client, req.params.pollId);
            res.json({ poll });
        } catch (err) {
            res.status(400).json({ error: err.message });
        }
    });

    api.post('/polls/:pollId/remind', async (req, res) => {
        try {
            const mentionUsers = Boolean(req.body?.mentionUsers);
            const result = await pollDiscord.sendMissingVotersReminder(client, req.params.pollId, { mentionUsers });
            res.json(result);
        } catch (err) {
            res.status(400).json({ error: err.message });
        }
    });

    api.delete('/polls/:pollId', async (req, res) => {
        try {
            const deleteDiscordMessage = req.query.deleteMessage === '1';
            const removed = await pollDiscord.deletePollWithOptionalMessage(client, req.params.pollId, {
                deleteDiscordMessage
            });
            res.json({ removed });
        } catch (err) {
            res.status(400).json({ error: err.message });
        }
    });

    app.use('/api/hud', api);
}

module.exports = { registerHudRoutes };
