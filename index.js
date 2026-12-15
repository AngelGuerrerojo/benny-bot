require('dotenv').config();
const { Client, GatewayIntentBits, AttachmentBuilder, PermissionFlagsBits } = require('discord.js');
const { createCanvas } = require('canvas');
const express = require('express');
const { registerHudRoutes } = require('./src/hudServer');
const { handlePollInteraction, syncPollMessageInDiscord } = require('./src/pollDiscord');
const pollStore = require('./src/pollStore');

// =========================================================
// FACHADA PARA RENDER + HUD LOCAL (Express)
// =========================================================
const app = express();
const PORT = process.env.PORT || 3000;

app.get('/', (req, res) => {
    res.send('Sigo aquí, desgraciadamente. El bot está vivo.');
});

// =========================================================
// CONFIGURACIÓN Y UTILIDADES DE CLASIFICACIÓN / LIMPIEZA
// =========================================================
const TIMEZONE = process.env.BOT_TIMEZONE || 'America/Mexico_City';
const MAX_DISCORD_FILE_BYTES = 8 * 1024 * 1024; // 8 MB seguro para servidores sin boost
const BATCH_DELAY_MS = 400;

const datePartsFormatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
});

const monthLabelFormatter = new Intl.DateTimeFormat('es-MX', {
    timeZone: TIMEZONE,
    month: 'long',
    year: 'numeric'
});

/**
 * Obtiene fecha desglosada en la zona horaria configurada para evitar desfases
 * en servidores alojados en UTC (como Render).
 */
function getMessageDateInfo(timestamp) {
    const date = new Date(timestamp);
    const parts = datePartsFormatter.formatToParts(date);
    const lookup = Object.fromEntries(parts.map(p => [p.type, p.value]));
    const year = lookup.year;
    const month = lookup.month;
    const day = lookup.day;
    const rawMonthLabel = monthLabelFormatter.format(date).replace(/\s+de\s+/i, ' ');

    return {
        year,
        monthKey: `${year}-${month}`,
        monthLabel: rawMonthLabel.toUpperCase(),
        isoDate: `${year}-${month}-${day}`
    };
}

/**
 * Normaliza texto de Discord: resuelve menciones legibles, limpia emojis custom,
 * descarta mensajes que son únicamente links/GIFs y colapsa saltos de línea y viñetas.
 */
function cleanQuoteText(msg) {
    let raw = msg.cleanContent ?? msg.content ?? '';
    if (!raw) return '';

    raw = raw
        .replace(/''/g, '"')
        .replace(/[“”]/g, '"')
        .replace(/[‘’]/g, "'")
        .replace(/<a?:([a-zA-Z0-9_]+):\d+>/g, ':$1:')
        .replace(/https?:\/\/(?:tenor\.com|giphy\.com|media\d*\.giphy\.com|cdn\.discordapp\.com|media\.discordapp\.net)\S*/gi, '');

    // Si tras quitar cualquier URL no queda texto real, no es una frase útil
    const textWithoutUrls = raw.replace(/https?:\/\/\S+/gi, '').trim();
    if (!textWithoutUrls) return '';

    const cleanedLines = raw
        .split(/\r?\n|\r/)
        .map(line =>
            line
                .replace(/^\s*>+\s?/, '')
                .replace(/^\s*[-*•]\s+/, '')
                .replace(/\s{2,}/g, ' ')
                .trim()
        )
        .filter(Boolean);

    return cleanedLines.join(' | ').replace(/\s{2,}/g, ' ').trim();
}

/**
 * Filtra ruido evidente (mensajes mínimos o muletillas de 1 palabra).
 */
function isNoiseOrShort(text) {
    const alphaOnly = text.replace(/[^\p{L}\p{N}]/gu, '');
    if (alphaOnly.length < 4) return true;

    const words = text.trim().split(/\s+/);
    if (words.length === 1) {
        return /^(?:x+d+|j+[aei]+j*[aei]*|h+a+h*[aei]*|k+e+|ok+|s[ií]+|no+|lol|lmao|wtf|nmms|alv|bro|wey|simon|aja+|sip|nop)$/i.test(alphaOnly);
    }
    return false;
}

/**
 * Intenta detectar el autor citado dentro de la frase para estadísticas rápidas
 * (soporta formatos comunes como `"frase" - Autor` o `Autor: frase`).
 */
function extractQuotedAuthor(text) {
    const suffixMatch = text.match(/(?:^|\s)(?:-|—|~)\s*([^|"'()[\]{}<>\n]{2,25})$/);
    if (suffixMatch) {
        const candidate = suffixMatch[1].trim();
        const before = text.slice(0, suffixMatch.index).trim();
        const wordCount = candidate.split(/\s+/).length;
        if (before.length >= 3 && wordCount <= 3 && !/[?!.:,]/.test(candidate) && !/^\d+$/.test(candidate)) {
            return candidate;
        }
    }

    const prefixMatch = text.match(/^([A-Za-zÁÉÍÓÚÜÑáéíóúüñ][A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9_ .-]{1,22}):\s+(.{3,})$/);
    if (prefixMatch) {
        const candidate = prefixMatch[1].trim();
        const wordCount = candidate.split(/\s+/).length;
        if (wordCount <= 2 && !/^(?:https?|ftp)$/i.test(candidate)) {
            return candidate;
        }
    }

    return null;
}

function escapeCsvCell(value) {
    const str = String(value ?? '');
    return `"${str.replace(/"/g, '""')}"`;
}

function buildSummaryLines(stats, entries) {
    const authorCounts = new Map();
    const monthCounts = new Map();

    for (const entry of entries) {
        monthCounts.set(entry.monthLabel, (monthCounts.get(entry.monthLabel) || 0) + 1);
        if (entry.detectedAuthor) {
            const key = entry.detectedAuthor.toLowerCase();
            const prev = authorCounts.get(key) || { name: entry.detectedAuthor, count: 0 };
            prev.count += 1;
            authorCounts.set(key, prev);
        }
    }

    const lines = [
        '==================================================',
        'RESUMEN DEL ARCHIVO (BENNY\'S AWARDS)',
        '==================================================',
        `Frases guardadas: ${entries.length}`,
        `Mensajes revisados: ${stats.scanned}`,
        `Descartados (bots/sistema/comandos): ${stats.skippedMeta}`,
        `Descartados (vacíos/solo links o ruido): ${stats.skippedNoise}`,
        `Duplicados omitidos: ${stats.skippedDuplicates}`
    ];

    if (monthCounts.size > 0) {
        lines.push('', 'Por mes:');
        for (const [label, count] of monthCounts.entries()) {
            lines.push(`- ${label}: ${count}`);
        }
    }

    if (authorCounts.size > 0) {
        const topAuthors = [...authorCounts.values()]
            .sort((a, b) => b.count - a.count)
            .slice(0, 10);
        lines.push('', 'Autores más citados (detectados automáticamente):');
        for (const item of topAuthors) {
            lines.push(`- ${item.name}: ${item.count}`);
        }
    }

    return lines;
}

function formatExportOutput({ entries, format, stats }) {
    if (format === 'csv') {
        const header = 'Fecha,Mes,SubidoPor,AutorDetectado,Frase';
        const rows = entries.map(e =>
            [
                escapeCsvCell(e.isoDate),
                escapeCsvCell(e.monthLabel),
                escapeCsvCell(e.uploader),
                escapeCsvCell(e.detectedAuthor || ''),
                escapeCsvCell(e.text)
            ].join(',')
        );
        return {
            ext: 'csv',
            content: '\uFEFF' + [header, ...rows].join('\n')
        };
    }

    if (format === 'plano') {
        return {
            ext: 'txt',
            content: entries.map(e => e.text).join('\n')
        };
    }

    const bodyLines = [];
    if (format === 'detallado') {
        for (const e of entries) {
            bodyLines.push(`[${e.isoDate} | ${e.uploader}] ${e.text}`);
        }
    } else {
        let currentMonth = null;
        for (const e of entries) {
            if (e.monthKey !== currentMonth) {
                if (currentMonth !== null) bodyLines.push('');
                bodyLines.push(`=== ${e.monthLabel} ===`);
                currentMonth = e.monthKey;
            }
            bodyLines.push(e.text);
        }
    }

    const summary = buildSummaryLines(stats, entries);
    return {
        ext: 'txt',
        content: [...bodyLines, '', ...summary].join('\n')
    };
}

/**
 * Envuelve el texto en renglones respetando saltos de línea manuales y ajustando
 * el tamaño de fuente si la frase es demasiado larga para el lienzo.
 */
function layoutQuoteLines(ctx, text, maxWidth, maxHeight) {
    const fontSizes = [40, 34, 28, 24];

    for (const fontSize of fontSizes) {
        const lineHeight = Math.round(fontSize * 1.28);
        ctx.font = `italic ${fontSize}px Arial`;
        const lines = [];

        for (const paragraph of text.split(/\r?\n/)) {
            const words = paragraph.trim().split(/\s+/).filter(Boolean);
            if (words.length === 0) continue;

            let line = '';
            for (let i = 0; i < words.length; i++) {
                const testLine = line ? `${line} ${words[i]}` : words[i];
                if (ctx.measureText(testLine).width > maxWidth && line) {
                    lines.push(line);
                    line = words[i];
                } else {
                    line = testLine;
                }
            }
            if (line) lines.push(line);
        }

        if (lines.length * lineHeight <= maxHeight || fontSize === fontSizes[fontSizes.length - 1]) {
            return { lines, lineHeight };
        }
    }
}

// =========================================================
// CONFIGURACIÓN DEL BOT DE DISCORD (BENITO)
// =========================================================
const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent
    ]
});

registerHudRoutes(app, client);

app.listen(PORT, () => {
    console.log(`Servidor web abierto en el puerto ${PORT}. Listo para Render.`);
    console.log(`🕵️ HUD Secreto de Benito (solo local): http://localhost:${PORT}/hud`);
});

client.on('ready', async () => {
    console.log(`¡Bot encendido y conectado como ${client.user.tag}!`);

    try {
        console.log('Registrando comandos de barra (Slash Commands)...');

        await client.application.commands.set([
            {
                name: 'limpiar',
                description: 'Limpia una cantidad específica de mensajes en el chat.',
                options: [
                    {
                        name: 'cantidad',
                        description: 'Cuántos mensajes quieres borrar (1-100)',
                        type: 4, // INTEGER
                        required: true,
                        min_value: 1,
                        max_value: 100
                    }
                ]
            },
            {
                name: 'extraerfrases',
                description: 'Saca, limpia y clasifica el historial de frases para los Bennys.',
                options: [
                    {
                        name: 'anio',
                        description: 'Filtro por año de 4 dígitos (Ej: 2026)',
                        type: 3, // STRING
                        required: false
                    },
                    {
                        name: 'formato',
                        description: 'Cómo organizar el archivo exportado (por defecto: Por meses)',
                        type: 3, // STRING
                        required: false,
                        choices: [
                            { name: 'Por meses (lectura fácil en TXT)', value: 'meses' },
                            { name: 'Solo texto limpio (una frase por línea)', value: 'plano' },
                            { name: 'Detallado (fecha y autor en TXT)', value: 'detallado' },
                            { name: 'Tabla CSV (para Excel / Google Sheets)', value: 'csv' }
                        ]
                    },
                    {
                        name: 'solo_unicas',
                        description: 'Omitir repetidas y ruido corto como "xd" (por defecto: Sí)',
                        type: 5, // BOOLEAN
                        required: false
                    }
                ]
            },
            {
                name: 'citar',
                description: 'Crea una imagen de cita al estilo pensador célebre.',
                options: [
                    {
                        name: 'frase',
                        description: 'La frase que quieres inmortalizar',
                        type: 3, // STRING
                        required: true
                    },
                    {
                        name: 'autor',
                        description: 'Quién dijo esta joya',
                        type: 3, // STRING
                        required: true
                    }
                ]
            }
        ]);

        console.log('Comandos registrados con éxito.');

        const openPolls = pollStore.listPolls().filter(p => p.status === 'open' && p.messageId);
        for (const p of openPolls) {
            await syncPollMessageInDiscord(client, p.id).catch(err =>
                console.warn(`No se pudo sincronizar encuesta activa ${p.id}:`, err.message)
            );
        }
        if (openPolls.length > 0) {
            console.log(`Encuestas activas actualizadas en Discord: ${openPolls.length}`);
        }
    } catch (error) {
        console.error('Error registrando los comandos:', error);
    }
});

client.on('interactionCreate', async interaction => {
    if (interaction.isStringSelectMenu() || interaction.isButton()) {
        try {
            await handlePollInteraction(interaction);
        } catch (error) {
            console.error('Error procesando voto de encuesta:', error);
        }
        return;
    }

    if (!interaction.isChatInputCommand()) return;

    const { commandName } = interaction;

    // ---------------------------------------------------------
    // COMANDO 1: EL CONSERJE (/limpiar)
    // ---------------------------------------------------------
    if (commandName === 'limpiar') {
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages)) {
            return interaction.reply({
                content: 'No tienes permiso de gestionar mensajes. Ni a mí me pagan por hacer caso a cualquiera.',
                ephemeral: true
            });
        }

        const cantidad = interaction.options.getInteger('cantidad');
        if (cantidad <= 0 || cantidad > 100) {
            return interaction.reply({
                content: 'Es del 1 al 100. Tampoco te cuesta tanto contar bien.',
                ephemeral: true
            });
        }

        try {
            const mensajesBorrados = await interaction.channel.bulkDelete(cantidad, true);
            const aviso = await interaction.reply({
                content: `🧹 Ya barrí ${mensajesBorrados.size} mensajes de su cochinero. De nada.`,
                fetchReply: true
            });

            setTimeout(() => {
                aviso.delete().catch(() => {});
            }, 5000);
        } catch (error) {
            console.error(error);
            interaction.reply({
                content: 'Algo salió mal al borrar. Revisa que me hayan dado permiso de "Gestionar mensajes", porque magia no hago.',
                ephemeral: true
            });
        }
    }

    // ---------------------------------------------------------
    // COMANDO 2: EL ARCHIVISTA (/extraerfrases)
    // ---------------------------------------------------------
    if (commandName === 'extraerfrases') {
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages)) {
            return interaction.reply({
                content: '¿Y tú con qué autoridad vienes a pedirme el archivo? Necesitas permiso de gestionar mensajes.',
                ephemeral: true
            });
        }

        const targetYear = interaction.options.getString('anio')?.trim() || null;
        if (targetYear && !/^\d{4}$/.test(targetYear)) {
            return interaction.reply({
                content: `"${targetYear}" no es un año válido. Pon 4 dígitos como \`2026\`, no me hagas perder el tiempo.`,
                ephemeral: true
            });
        }

        const format = interaction.options.getString('formato') || 'meses';
        const filterNoiseAndDupes = interaction.options.getBoolean('solo_unicas') ?? true;

        const mensajeInicio = targetYear
            ? `😒 Qué flojera... Bueno, déjame escarbar las frases de **${targetYear}** (${format}). Espérate.`
            : `😒 ¿TODO el historial? Qué ganas de ponerme a chambear. Ahí voy (${format})...`;

        try {
            await interaction.deferReply();
            await interaction.editReply(mensajeInicio);

            const collected = [];
            const seenTexts = new Set();
            const stats = {
                scanned: 0,
                skippedMeta: 0,
                skippedNoise: 0,
                skippedDuplicates: 0
            };

            let lastId = null;
            let isFetching = true;
            let batchCount = 0;

            while (isFetching) {
                const options = { limit: 100 };
                if (lastId) options.before = lastId;

                const messages = await interaction.channel.messages.fetch(options);
                if (messages.size === 0) break;

                batchCount += 1;

                for (const msg of messages.values()) {
                    stats.scanned += 1;
                    const dateInfo = getMessageDateInfo(msg.createdTimestamp);

                    if (targetYear) {
                        if (Number(dateInfo.year) < Number(targetYear)) {
                            isFetching = false;
                            break;
                        }
                        if (dateInfo.year !== targetYear) continue;
                    }

                    if (msg.author.bot || msg.system || msg.content.startsWith('!') || msg.content.startsWith('/')) {
                        stats.skippedMeta += 1;
                        continue;
                    }

                    const cleanText = cleanQuoteText(msg);
                    if (!cleanText || (filterNoiseAndDupes && isNoiseOrShort(cleanText))) {
                        stats.skippedNoise += 1;
                        continue;
                    }

                    if (filterNoiseAndDupes) {
                        const dedupeKey = cleanText.toLowerCase();
                        if (seenTexts.has(dedupeKey)) {
                            stats.skippedDuplicates += 1;
                            continue;
                        }
                        seenTexts.add(dedupeKey);
                    }

                    collected.push({
                        text: cleanText,
                        isoDate: dateInfo.isoDate,
                        monthKey: dateInfo.monthKey,
                        monthLabel: dateInfo.monthLabel,
                        uploader: msg.member?.displayName || msg.author.globalName || msg.author.username,
                        detectedAuthor: extractQuotedAuthor(cleanText)
                    });
                }

                if (!isFetching) break;
                lastId = messages.last().id;

                if (batchCount % 10 === 0) {
                    await interaction.editReply(
                        `😮‍💨 Sigo buscando... Llevo ${stats.scanned} mensajes revisados y ${collected.length} frases rescatadas.`
                    ).catch(() => {});
                }

                await new Promise(resolve => setTimeout(resolve, BATCH_DELAY_MS));
            }

            collected.reverse();

            if (collected.length === 0) {
                const vacioMsg = targetYear
                    ? `Busqué por todos lados y no encontré ni una sola frase útil para **${targetYear}**. Qué desperdicio de energía.`
                    : 'No encontré ni una frase útil en este canal. Puro silencio o pura basura.';
                return interaction.editReply(vacioMsg);
            }

            const { ext, content } = formatExportOutput({
                entries: collected,
                format,
                stats
            });

            const buffer = Buffer.from(content, 'utf8');
            if (buffer.byteLength > MAX_DISCORD_FILE_BYTES) {
                return interaction.editReply(
                    `El archivo pesa demasiado para Discord (${(buffer.byteLength / (1024 * 1024)).toFixed(2)} MB). Filtra por un año específico o usa \`solo_unicas: True\`.`
                );
            }

            const yearLabel = targetYear || 'todas';
            const safeChannel = interaction.channel.name.replace(/[^a-zA-Z0-9_-]/g, '_');
            const fileName = `frases_${yearLabel}_${safeChannel}.${ext}`;
            const archivoDiscord = new AttachmentBuilder(buffer, { name: fileName });

            const extraInfo = filterNoiseAndDupes
                ? ` (omití ${stats.skippedNoise} de ruido/links y ${stats.skippedDuplicates} repetidas)`
                : '';

            await interaction.editReply({
                content: `😮‍💨 Ya quedó, ya me puedo ir a dormir. Saqué **${collected.length} frases**${extraInfo}.`,
                files: [archivoDiscord]
            });
        } catch (error) {
            console.error('Ocurrió un error en la extracción:', error);
            if (interaction.deferred) {
                await interaction.editReply('Se rompió algo intentando leer el archivo histórico. Revisa la consola porque yo no pienso adivinar.');
            } else {
                await interaction.reply({
                    content: 'Ocurrió un error al procesar las frases.',
                    ephemeral: true
                });
            }
        }
    }

    // ---------------------------------------------------------
    // COMANDO 3: EL FILÓSOFO (/citar)
    // ---------------------------------------------------------
    if (commandName === 'citar') {
        const frase = interaction.options.getString('frase');
        const autor = interaction.options.getString('autor');

        await interaction.deferReply();

        try {
            const canvas = createCanvas(800, 400);
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#1e1e1e';
            ctx.fillRect(0, 0, canvas.width, canvas.height);

            // Comillas gigantes de fondo
            ctx.font = 'bold 300px sans-serif';
            ctx.fillStyle = 'rgba(255, 255, 255, 0.05)';
            ctx.fillText('"', 50, 250);

            // Configurar el texto de la frase
            ctx.fillStyle = '#ffffff';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';

            const { lines, lineHeight } = layoutQuoteLines(ctx, frase, 700, 260);
            const startY = (canvas.height / 2) - ((lines.length * lineHeight) / 2) + (lineHeight / 2) - 20;

            for (let i = 0; i < lines.length; i++) {
                ctx.fillText(lines[i], canvas.width / 2, startY + (i * lineHeight));
            }

            // Nombre del autor
            ctx.font = 'bold 30px Arial';
            ctx.fillStyle = '#a8a8a8';
            ctx.textAlign = 'right';
            ctx.fillText(`— ${autor}`, canvas.width - 50, canvas.height - 40);

            const buffer = canvas.toBuffer('image/png');
            const attachment = new AttachmentBuilder(buffer, { name: 'cita.png' });

            await interaction.editReply({
                content: '🎨 Ahí está su tarjetita filosófica. Qué gran aporte a la humanidad.',
                files: [attachment]
            });
        } catch (error) {
            console.error('Error al generar la imagen:', error);
            await interaction.editReply('Se trabó Canvas intentando dibujar esa joya literaria. Revisa la consola.');
        }
    }
});

client.login(process.env.DISCORD_TOKEN);
