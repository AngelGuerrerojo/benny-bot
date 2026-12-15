const {
    EmbedBuilder,
    ActionRowBuilder,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelType,
    PermissionFlagsBits
} = require('discord.js');
const pollStore = require('./pollStore');

const MEMBER_CACHE_TTL_MS = 25 * 1000;
const memberFetchTimestamps = new Map();

function truncate(text, maxLength) {
    const str = String(text || '');
    if (str.length <= maxLength) return str;
    return `${str.slice(0, maxLength - 1)}…`;
}

/**
 * Estima el ancho visual aproximado en la fuente de Discord (gg sans),
 * ya que el menú desplegable corta visualmente la primera línea (label)
 * alrededor de ~52-58 caracteres aunque la API acepte 100.
 */
function estimateVisualUnits(str) {
    let units = 0;
    for (const ch of str) {
        if ('ilI1.,:;\'"!|¡¿()[] '.includes(ch)) units += 0.58;
        else if ('MW@#%&'.includes(ch)) units += 1.35;
        else if (ch >= 'A' && ch <= 'Z') units += 1.15;
        else units += 1.0;
    }
    return units;
}

/**
 * Divide una frase larga por palabras para aprovechar las 2 líneas visibles
 * de cada opción en el menú de Discord: label (línea 1) + description (línea 2).
 */
function splitOptionForDropdown(fullText, maxLabelUnits = 50) {
    const clean = String(fullText || '').trim();
    if (clean.length <= 100 && estimateVisualUnits(clean) <= maxLabelUnits) {
        return { label: clean, description: '' };
    }

    const words = clean.split(/\s+/);
    let head = '';

    for (let i = 0; i < words.length; i++) {
        const candidate = head ? `${head} ${words[i]}` : words[i];
        if (candidate.length > 100 || estimateVisualUnits(candidate) > maxLabelUnits) {
            if (!head) {
                return {
                    label: truncate(clean, 52),
                    description: truncate(clean.slice(51).trim(), 100)
                };
            }
            return {
                label: head,
                description: truncate(words.slice(i).join(' '), 100)
            };
        }
        head = candidate;
    }

    return { label: truncate(head, 100), description: '' };
}

function buildPollMessagePayload(poll) {
    const isClosed = poll.status === 'closed';
    const useButtons = poll.uiMode === 'buttons' && poll.maxSelections === 1;

    const optionLines = poll.options.map(opt => `**${opt.index}.** ${opt.text}`);

    const descParts = [];
    if (poll.description) {
        descParts.push(poll.description, '');
    }
    descParts.push(optionLines.join('\n\n'), '');

    if (poll.roleName) {
        descParts.push(`👥 **Participan:** @${poll.roleName}`);
    }
    descParts.push(
        '🕵️ **Voto 100% secreto:** Nadie en el canal verá qué elegiste ni cómo van los resultados. Puedes cambiar tu voto mientras siga abierta.'
    );

    const footerText = isClosed
        ? '🔒 Votación cerrada • Ya no se reciben más votos'
        : useButtons
            ? '🟢 Votación abierta • Lee las frases arriba y presiona el botón con su número'
            : `🟢 Votación abierta • Elige ${poll.maxSelections === 1 ? '1 opción' : `hasta ${poll.maxSelections} opciones`} en el menú`;

    const embed = new EmbedBuilder()
        .setColor(isClosed ? 0x555555 : 0xf5c542)
        .setAuthor({ name: "🏆 BENNY'S AWARDS — VOTACIÓN OFICIAL" })
        .setTitle(truncate(poll.title, 250))
        .setDescription(truncate(descParts.join('\n'), 4050))
        .setFooter({ text: footerText });

    const checkButton = new ButtonBuilder()
        .setCustomId(`poll_myvote:${poll.id}`)
        .setLabel('🔎 Ver mi voto actual')
        .setStyle(ButtonStyle.Secondary);

    if (useButtons) {
        const rows = [];
        let currentRow = new ActionRowBuilder();

        poll.options.forEach((opt, idx) => {
            if (idx > 0 && idx % 5 === 0) {
                rows.push(currentRow);
                currentRow = new ActionRowBuilder();
            }
            currentRow.addComponents(
                new ButtonBuilder()
                    .setCustomId(`poll_btnvote:${poll.id}:${opt.id}`)
                    .setLabel(`Opción ${opt.index}`)
                    .setStyle(ButtonStyle.Primary)
                    .setDisabled(isClosed)
            );
        });
        if (currentRow.components.length > 0) {
            rows.push(currentRow);
        }

        if (poll.options.length <= 24) {
            if (rows[rows.length - 1].components.length < 5) {
                rows[rows.length - 1].addComponents(checkButton);
            } else if (rows.length < 5) {
                rows.push(new ActionRowBuilder().addComponents(checkButton));
            }
        }

        return {
            embeds: [embed],
            components: rows
        };
    }

    const selectMenu = new StringSelectMenuBuilder()
        .setCustomId(`poll_vote:${poll.id}`)
        .setPlaceholder(
            isClosed
                ? '🔒 Esta votación ya cerró'
                : poll.maxSelections > 1
                    ? `Elige de 1 a ${poll.maxSelections} opciones en secreto...`
                    : 'Elige tu opción en secreto aquí...'
        )
        .setMinValues(1)
        .setMaxValues(isClosed ? 1 : Math.min(poll.maxSelections, poll.options.length))
        .setDisabled(isClosed);

    for (const opt of poll.options) {
        const fullLabel = `${opt.index}. ${opt.text}`;
        const { label, description } = splitOptionForDropdown(fullLabel);

        const optionBuilder = new StringSelectMenuOptionBuilder()
            .setLabel(label)
            .setValue(opt.id);

        if (description) {
            optionBuilder.setDescription(description);
        }

        selectMenu.addOptions(optionBuilder);
    }

    return {
        embeds: [embed],
        components: [
            new ActionRowBuilder().addComponents(selectMenu),
            new ActionRowBuilder().addComponents(checkButton)
        ]
    };
}

async function resolveGuildAndChannel(client, guildId, channelId) {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) {
        throw new Error('Benito no encuentra ese servidor o no está conectado.');
    }

    const channel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);
    if (!channel || !channel.isTextBased()) {
        throw new Error('No se encontró el canal de texto seleccionado.');
    }

    return { guild, channel };
}

async function ensureGuildMembersLoaded(guild, forceRefresh = false) {
    const lastFetch = memberFetchTimestamps.get(guild.id) || 0;
    const now = Date.now();
    if (!forceRefresh && now - lastFetch < MEMBER_CACHE_TTL_MS && guild.members.cache.size > 1) {
        return;
    }

    await guild.members.fetch();
    memberFetchTimestamps.set(guild.id, Date.now());
}

async function listGuildMetadata(client, guildId) {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) {
        throw new Error('Servidor no encontrado.');
    }

    await Promise.all([
        guild.channels.fetch().catch(() => null),
        guild.roles.fetch().catch(() => null)
    ]);

    const me = await guild.members.fetchMe().catch(() => guild.members.me);

    const channels = [...guild.channels.cache.values()]
        .filter(ch =>
            ch &&
            (ch.type === ChannelType.GuildText || ch.type === ChannelType.GuildAnnouncement)
        )
        .sort((a, b) => a.rawPosition - b.rawPosition)
        .map(ch => {
            const perms = me ? ch.permissionsFor(me) : null;
            const canSend = perms
                ? perms.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])
                : true;
            return {
                id: ch.id,
                name: ch.name,
                parentName: ch.parent?.name || '',
                canSend
            };
        });

    const roles = [...guild.roles.cache.values()]
        .filter(role => role.id !== guild.id && !role.managed)
        .sort((a, b) => b.position - a.position)
        .map(role => ({
            id: role.id,
            name: role.name,
            color: role.hexColor
        }));

    return {
        guild: { id: guild.id, name: guild.name, memberCount: guild.memberCount },
        channels,
        roles
    };
}

async function publishPollToDiscord(client, pollId) {
    const poll = pollStore.getPoll(pollId);
    if (!poll) throw new Error('Encuesta no encontrada.');
    if (poll.status !== 'draft') throw new Error('Esta encuesta ya fue publicada.');

    const { guild, channel } = await resolveGuildAndChannel(client, poll.guildId, poll.channelId);
    const role = poll.roleId ? guild.roles.cache.get(poll.roleId) : null;

    const previewPoll = {
        ...poll,
        status: 'open',
        guildName: guild.name,
        channelName: channel.name,
        roleName: role ? role.name : null
    };

    const payload = buildPollMessagePayload(previewPoll);
    const sentMessage = await channel.send({
        content: '📋 **Nueva votación de los Benny\'s Awards.** Voten abajo y no anden preguntando cómo van los resultados, que no les voy a decir.',
        ...payload
    });

    return pollStore.updatePoll(pollId, current => {
        current.status = 'open';
        current.messageId = sentMessage.id;
        current.guildName = guild.name;
        current.channelName = channel.name;
        current.roleName = role ? role.name : null;
        current.publishedAt = new Date().toISOString();
        current.closedAt = null;
        return current;
    });
}

async function setPollClosedState(client, pollId, shouldClose) {
    const poll = pollStore.getPoll(pollId);
    if (!poll) throw new Error('Encuesta no encontrada.');
    if (poll.status === 'draft') throw new Error('La encuesta aún es un borrador; publícala primero.');

    const nextStatus = shouldClose ? 'closed' : 'open';
    const updated = pollStore.updatePoll(pollId, current => {
        current.status = nextStatus;
        current.closedAt = shouldClose ? new Date().toISOString() : null;
        return current;
    });

    let discordUpdated = false;
    if (updated.messageId) {
        try {
            const { channel } = await resolveGuildAndChannel(client, updated.guildId, updated.channelId);
            const msg = await channel.messages.fetch(updated.messageId);
            await msg.edit(buildPollMessagePayload(updated));
            discordUpdated = true;
        } catch (err) {
            console.warn(`No se pudo editar el mensaje en Discord para encuesta ${pollId}:`, err.message);
        }
    }

    return { poll: updated, discordUpdated };
}

async function syncPollMessageInDiscord(client, pollId, { uiMode } = {}) {
    const existing = pollStore.getPoll(pollId);
    if (!existing) throw new Error('Encuesta no encontrada.');
    if (existing.status === 'draft' || !existing.messageId) {
        throw new Error('La encuesta aún no tiene mensaje publicado en Discord.');
    }

    const updated = pollStore.updatePoll(pollId, current => {
        if (uiMode === 'buttons' || uiMode === 'select') {
            current.uiMode = current.maxSelections > 1 ? 'select' : uiMode;
        }
        return current;
    });

    const { channel } = await resolveGuildAndChannel(client, updated.guildId, updated.channelId);
    const msg = await channel.messages.fetch(updated.messageId);
    await msg.edit(buildPollMessagePayload(updated));
    return updated;
}

async function getPollDetailsWithMembers(client, poll, { forceRefresh = false } = {}) {
    const votesMap = poll.votes || {};
    const optionMap = new Map(poll.options.map(opt => [opt.id, opt]));

    const countsByOption = new Map(poll.options.map(opt => [opt.id, []]));
    for (const vote of Object.values(votesMap)) {
        for (const optId of vote.optionIds || []) {
            if (countsByOption.has(optId)) {
                countsByOption.get(optId).push({
                    userId: vote.userId,
                    username: vote.username,
                    displayName: vote.displayName,
                    avatarUrl: vote.avatarUrl,
                    updatedAt: vote.updatedAt
                });
            }
        }
    }

    const totalVoters = Object.keys(votesMap).length;
    let totalSelections = 0;
    for (const voters of countsByOption.values()) {
        totalSelections += voters.length;
    }

    const optionResults = poll.options.map(opt => {
        const voters = countsByOption.get(opt.id) || [];
        const pctOfVoters = totalVoters > 0 ? Math.round((voters.length / totalVoters) * 1000) / 10 : 0;
        return {
            id: opt.id,
            index: opt.index,
            text: opt.text,
            count: voters.length,
            percentage: pctOfVoters,
            voters
        };
    });

    let eligibleMembers = [];
    let memberLoadError = null;

    const guild = client.guilds.cache.get(poll.guildId);
    if (guild) {
        try {
            await ensureGuildMembersLoaded(guild, forceRefresh);
            const channel = guild.channels.cache.get(poll.channelId) || await guild.channels.fetch(poll.channelId).catch(() => null);

            eligibleMembers = [...guild.members.cache.values()]
                .filter(member => {
                    if (member.user.bot) return false;
                    if (channel && !channel.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel)) {
                        return false;
                    }
                    if (poll.roleId && !member.roles.cache.has(poll.roleId)) {
                        return false;
                    }
                    return true;
                })
                .map(member => ({
                    userId: member.id,
                    username: member.user.username,
                    displayName: member.displayName || member.user.globalName || member.user.username,
                    avatarUrl: member.user.displayAvatarURL({ size: 64, extension: 'png' })
                }));
        } catch (err) {
            memberLoadError = err.message;
        }
    } else {
        memberLoadError = 'El bot aún no está conectado a ese servidor.';
    }

    const eligibleIdSet = new Set(eligibleMembers.map(m => m.userId));

    const voted = Object.values(votesMap)
        .map(v => ({
            userId: v.userId,
            username: v.username,
            displayName: v.displayName,
            avatarUrl: v.avatarUrl,
            updatedAt: v.updatedAt,
            isEligible: eligibleIdSet.size === 0 ? true : eligibleIdSet.has(v.userId),
            choices: (v.optionIds || []).map(id => {
                const found = optionMap.get(id);
                return found ? { id: found.id, index: found.index, text: found.text } : { id, index: '?', text: 'Opción eliminada' };
            })
        }))
        .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));

    const missing = eligibleMembers
        .filter(m => !votesMap[m.userId])
        .sort((a, b) => a.displayName.localeCompare(b.displayName, 'es'));

    const eligibleVotedCount = eligibleMembers.filter(m => Boolean(votesMap[m.userId])).length;

    return {
        poll,
        stats: {
            totalVoters,
            totalSelections,
            eligibleCount: eligibleMembers.length,
            eligibleVotedCount,
            missingCount: missing.length,
            turnoutPercentage: eligibleMembers.length > 0
                ? Math.round((eligibleVotedCount / eligibleMembers.length) * 1000) / 10
                : 0
        },
        optionResults,
        voted,
        missing,
        memberLoadError
    };
}

async function revealPollResultsInDiscord(client, pollId) {
    const poll = pollStore.getPoll(pollId);
    if (!poll) throw new Error('Encuesta no encontrada.');
    if (poll.status === 'draft') throw new Error('No puedes revelar resultados de un borrador.');

    const { channel } = await resolveGuildAndChannel(client, poll.guildId, poll.channelId);
    const details = await getPollDetailsWithMembers(client, poll);

    const sorted = [...details.optionResults].sort((a, b) => b.count - a.count);
    const medals = ['🥇', '🥈', '🥉'];

    const lines = sorted.map((opt, idx) => {
        const prefix = medals[idx] || `**#${idx + 1}**`;
        const barFilled = details.stats.totalVoters > 0 ? Math.round((opt.count / details.stats.totalVoters) * 10) : 0;
        const bar = '█'.repeat(barFilled) + '░'.repeat(Math.max(0, 10 - barFilled));
        return `${prefix} **${opt.text}**\n\`${bar}\` **${opt.count}** voto(s) (${opt.percentage}%)`;
    });

    const embed = new EmbedBuilder()
        .setColor(0xe67e22)
        .setAuthor({ name: "🏆 BENNY'S AWARDS — RESULTADOS OFICIALES" })
        .setTitle(truncate(poll.title, 250))
        .setDescription(truncate(lines.join('\n\n'), 4050))
        .setFooter({
            text: `Participación total: ${details.stats.totalVoters} votante(s) • Los votos individuales siguen siendo confidenciales`
        });

    await channel.send({
        content: '🥁 **Ya estuvo bueno de suspenso.** Aquí tienen los resultados oficiales (sin decir quién votó qué, no sean chismosos):',
        embeds: [embed]
    });

    return pollStore.updatePoll(pollId, current => {
        current.revealedAt = new Date().toISOString();
        return current;
    });
}

async function sendMissingVotersReminder(client, pollId, { mentionUsers = false } = {}) {
    const poll = pollStore.getPoll(pollId);
    if (!poll) throw new Error('Encuesta no encontrada.');
    if (poll.status !== 'open') throw new Error('La encuesta no está abierta.');

    const { channel } = await resolveGuildAndChannel(client, poll.guildId, poll.channelId);
    const details = await getPollDetailsWithMembers(client, poll, { forceRefresh: true });

    if (details.missing.length === 0) {
        throw new Error('¡Milagro! Ya votaron todos los participantes elegibles.');
    }

    const messageLink = poll.messageId
        ? `https://discord.com/channels/${poll.guildId}/${poll.channelId}/${poll.messageId}`
        : '';

    let text = `😒 A ver, todavía faltan **${details.missing.length}** flojo(s) por votar en **${poll.title}**. ${messageLink}`;

    if (mentionUsers) {
        const mentions = details.missing.slice(0, 35).map(m => `<@${m.userId}>`).join(' ');
        const extra = details.missing.length > 35 ? ` (y ${details.missing.length - 35} más)` : '';
        text += `\nSí, hablo de ustedes: ${mentions}${extra}`;
    }

    await channel.send({
        content: text,
        allowedMentions: mentionUsers ? { users: details.missing.slice(0, 35).map(m => m.userId) } : { parse: [] }
    });

    return { remindedCount: details.missing.length };
}

async function deletePollWithOptionalMessage(client, pollId, { deleteDiscordMessage = false } = {}) {
    const poll = pollStore.getPoll(pollId);
    if (!poll) throw new Error('Encuesta no encontrada.');

    if (deleteDiscordMessage && poll.messageId && poll.guildId && poll.channelId) {
        try {
            const { channel } = await resolveGuildAndChannel(client, poll.guildId, poll.channelId);
            const msg = await channel.messages.fetch(poll.messageId);
            await msg.delete();
        } catch (err) {
            console.warn('No se pudo borrar el mensaje de Discord al eliminar la encuesta:', err.message);
        }
    }

    return pollStore.deletePoll(pollId);
}

async function processVoteSelection(interaction, pollId, selectedValues) {
    const poll = pollStore.getPoll(pollId);

    if (!poll) {
        return interaction.reply({
            content: 'Esa encuesta ya no existe en mis archivos. Llegaste tarde.',
            ephemeral: true
        });
    }

    if (poll.status !== 'open') {
        return interaction.reply({
            content: '🔒 Esa votación ya cerró. Te hubieras apurado antes.',
            ephemeral: true
        });
    }

    if (poll.roleId && !interaction.member?.roles?.cache?.has(poll.roleId)) {
        return interaction.reply({
            content: `No tienes el rol **@${poll.roleName || 'requerido'}** para votar en esta categoría. De mirón nada más.`,
            ephemeral: true
        });
    }

    try {
        const displayName = interaction.member?.displayName || interaction.user.globalName || interaction.user.username;
        const avatarUrl = interaction.user.displayAvatarURL({ size: 64, extension: 'png' });

        const { poll: updatedPoll, hadPreviousVote } = pollStore.recordVote(pollId, {
            userId: interaction.user.id,
            username: interaction.user.username,
            displayName,
            avatarUrl,
            optionIds: selectedValues
        });

        const chosenTexts = selectedValues
            .map(id => updatedPoll.options.find(o => o.id === id))
            .filter(Boolean)
            .map(o => `**#${o.index}** (${truncate(o.text, 110)})`)
            .join(', ');

        const replyText = hadPreviousVote
            ? `📝 Indeciso, ¿eh? Ya actualicé tu voto secreto a: ${chosenTexts}. Nadie más lo puede ver.`
            : `🗳️ Ya anoté tu voto secreto por: ${chosenTexts}. Nadie más en el servidor puede verlo, así que ni presumas.`;

        return interaction.reply({
            content: replyText,
            ephemeral: true
        });
    } catch (err) {
        return interaction.reply({
            content: `No pude guardar tu voto: ${err.message}`,
            ephemeral: true
        });
    }
}

async function handlePollInteraction(interaction) {
    if (interaction.isStringSelectMenu() && interaction.customId.startsWith('poll_vote:')) {
        const pollId = interaction.customId.slice('poll_vote:'.length);
        return processVoteSelection(interaction, pollId, interaction.values);
    }

    if (interaction.isButton() && interaction.customId.startsWith('poll_btnvote:')) {
        const parts = interaction.customId.split(':');
        const pollId = parts[1];
        const optionId = parts[2];
        return processVoteSelection(interaction, pollId, [optionId]);
    }

    if (interaction.isButton() && interaction.customId.startsWith('poll_myvote:')) {
        const pollId = interaction.customId.slice('poll_myvote:'.length);
        const poll = pollStore.getPoll(pollId);

        if (!poll) {
            return interaction.reply({
                content: 'Esa encuesta ya fue archivada o eliminada.',
                ephemeral: true
            });
        }

        const existing = poll.votes?.[interaction.user.id];
        if (!existing) {
            return interaction.reply({
                content: '😒 Todavía no has votado en esta encuesta. Usa el menú desplegable de arriba.',
                ephemeral: true
            });
        }

        const chosenList = existing.optionIds
            .map(id => poll.options.find(o => o.id === id))
            .filter(Boolean)
            .map(o => `• **#${o.index}** — ${o.text}`)
            .join('\n');

        return interaction.reply({
            content: `🕵️ **Tu voto secreto registrado en "${poll.title}":**\n${chosenList}`,
            ephemeral: true
        });
    }

    return false;
}

module.exports = {
    listGuildMetadata,
    publishPollToDiscord,
    setPollClosedState,
    syncPollMessageInDiscord,
    getPollDetailsWithMembers,
    revealPollResultsInDiscord,
    sendMissingVotersReminder,
    deletePollWithOptionalMessage,
    handlePollInteraction
};
