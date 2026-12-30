const cron = require('node-cron');
const { listProducts, hasExchange, hasNotified, addNotified } = require('../storage');
const { parseDate, daysUntil, TIMEZONE, getToday } = require('../utils/dates');
const { getAllUnits, getMemberSlackIds, getUnitById } = require('../config/unitsHelper');

// Alerta quando faltam ESTE número de dias OU MENOS (e o item ainda não venceu).
// Era `days === 7` (dia exato): se o servidor não rodasse naquele dia — o plano free do
// Render hiberna, além de redeploys — o alerta se perdia para sempre. Com <=, pega o item
// no próximo ciclo; o ledger de notificações garante que não reenvia.
const ALERT_DAYS = 7;

// O Slack recusa mensagens com mais de 50 blocos. Cada item ocupa 1 bloco e o
// cabeçalho/rodapé ocupam 5, então 45 seria o máximo; 40 deixa folga.
const MAX_ITEMS_PER_MESSAGE = 40;

// Divide os itens em lotes que cabem em uma mensagem, com os dados da parte
// (número, total de partes e total de itens) para o cabeçalho.
const splitIntoParts = (items) => {
  const total = Math.ceil(items.length / MAX_ITEMS_PER_MESSAGE);
  return Array.from({ length: total }, (_, i) => ({
    items: items.slice(i * MAX_ITEMS_PER_MESSAGE, (i + 1) * MAX_ITEMS_PER_MESSAGE),
    numero: i + 1,
    total,
    totalItens: items.length
  }));
};

// Memória simples para evitar duplicação no mesmo ciclo de vida do processo
const executionHistory = new Set();

const scheduleNotifications = (app) => {
  // Horários: 08:00, 12:00, 15:00, 17:00
  const times = ['0 8 * * *', '0 12 * * *', '0 15 * * *', '0 17 * * *'];

  times.forEach((timeExpression) => {
    cron.schedule(timeExpression, async () => {
      console.log(`⏰ Executando job de notificação: ${timeExpression}`);
      await runNotificationJob(app);
    }, {
      timezone: TIMEZONE
    });
  });
};

// Seleciona, por unidade, os itens que vencem em até ALERT_DAYS dias (e ainda não
// venceram), pulando os já trocados e os que já receberam alerta para esta validade.
// Extraído para ser testável sem depender do Slack nem do dedup por horário.
const selectAlertsByUnit = async (products) => {
  const alertsByUnit = {};
  for (const p of products) {
    const days = daysUntil(parseDate(p.VALIDADE));
    // Number.isFinite pula datas malformadas: daysUntil retorna NaN, e NaN não é < 0
    // nem > ALERT_DAYS, então sem esta guarda o item entraria no alerta indevidamente.
    if (!Number.isFinite(days) || days < 0 || days > ALERT_DAYS) continue;

    const unidade = p.UNIDADE;
    if (!unidade) continue;

    if (await hasExchange(p.SKU, unidade, p.VALIDADE)) {
      console.log(`Produto ${p.SKU} (validade ${p.VALIDADE}) já foi trocado na unidade ${unidade}. Pulando.`);
      continue;
    }
    if (await hasNotified(p.SKU, unidade, p.VALIDADE)) continue; // já avisado; não reenvia

    if (!alertsByUnit[unidade]) alertsByUnit[unidade] = [];
    alertsByUnit[unidade].push(p);
  }
  return alertsByUnit;
};

const runNotificationJob = async (app) => {
  const now = getToday();
  const currentHour = new Date().toLocaleTimeString('pt-BR', { timeZone: TIMEZONE, hour: '2-digit' });
  const runKey = `${now.toISODate()}-${currentHour}`;

  if (executionHistory.has(runKey)) {
    console.log(`Job já executado hoje neste horário (${runKey}). Pulando.`);
    return;
  }

  try {
    const products = await listProducts();

    // 1. Selecionar itens que vencem em até ALERT_DAYS dias, ainda não trocados nem avisados.
    const alertsByUnit = await selectAlertsByUnit(products);

    // 2. Enviar DMs para TODOS os membros de cada unidade
    for (const [unidade, items] of Object.entries(alertsByUnit)) {
      if (items.length === 0) continue;

      const memberSlackIds = getMemberSlackIds(unidade);
      if (memberSlackIds.length === 0) {
        console.warn(`Nenhum membro configurado para a unidade ${unidade}`);
        continue;
      }

      // Cada parte é enviada e registrada separadamente: se uma falhar, só os itens dela
      // são reenviados no próximo ciclo, sem repetir os que já chegaram.
      for (const part of splitIntoParts(items)) {
        let anySuccess = false;
        for (const slackUserId of memberSlackIds) {
          try {
            await sendPartToMember(app, slackUserId, part, unidade);
            anySuccess = true;
            console.log(`Mensagem enviada para ${slackUserId} (unidade: ${unidade}, parte ${part.numero}/${part.total}) com ${part.items.length} itens.`);
          } catch (err) {
            console.error(`Falha ao enviar alertas para ${slackUserId}:`, err?.data?.error || err.message || err);
          }
        }

        // Só marca como notificado se ALGUÉM recebeu. Se todos falharem, deixa para o próximo
        // ciclo tentar de novo (não perde o alerta).
        if (anySuccess) {
          for (const item of part.items) {
            try {
              await addNotified({ sku: item.SKU, unidade, validade: item.VALIDADE });
            } catch (err) {
              console.error(`Falha ao registrar notificação de ${item.SKU}/${unidade}:`, err.message);
            }
          }
        }
      }
    }

    executionHistory.add(runKey);
    if (executionHistory.size > 20) executionHistory.clear();

  } catch (error) {
    console.error('Erro no job de notificação:', error);
  }
};

// Constroi o payload com botões "Trocar". `part` só é usado quando o alerta foi dividido.
const buildAlertPayload = (items, unidade, part = null) => {
  const unit = getUnitById(unidade);
  const unitName = unit ? unit.name : unidade;
  const totalItens = part ? part.totalItens : items.length;
  const partLabel = part && part.total > 1 ? ` (parte ${part.numero} de ${part.total})` : '';
  const textFallback = `⚠️ Lembrete: ${totalItens} demonstrador(es) da ${unitName} vencem em 7 dias.${partLabel}`;

  const blocks = [];

  // Header
  blocks.push({
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: `:warning: *Lembrete de validade — faltam 7 dias*${partLabel}\n*Unidade:* ${unitName}\nForam encontrados *${totalItens}* demonstrador(es) que vencem em 7 dias.`
    }
  });
  blocks.push({ type: 'divider' });

  // Itens com botão "Trocar"
  items.forEach(item => {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*${item.NOME}*\nSKU: ${item.SKU} | Vence em: ${item.VALIDADE}`
      },
      accessory: {
        type: 'button',
        text: { type: 'plain_text', text: 'Trocar', emoji: true },
        style: 'primary',
        action_id: `trocar_${item.SKU}`,
        value: JSON.stringify({ sku: item.SKU, unidade: unidade, validade: item.VALIDADE })
      }
    });
  });

  blocks.push({ type: 'divider' });

  // Link para ver itens da unidade
  const appUrl = process.env.APP_URL || 'http://localhost:3000';
  blocks.push({
    type: 'actions',
    elements: [{
      type: 'button',
      text: { type: 'plain_text', text: 'Ver todos os itens da unidade', emoji: true },
      url: `${appUrl}/items?unidade=${unidade}`
    }]
  });

  // Footer
  blocks.push({
    type: 'context',
    elements: [{
      type: 'mrkdwn',
      text: 'Clique em "Trocar" para marcar o demonstrador como trocado e parar os alertas.'
    }]
  });

  return { text: textFallback, blocks };
};

// Envia todos os itens para um membro, em quantas mensagens forem necessárias
const sendAlertsToMember = async (app, slackUserId, items, unidade) => {
  for (const part of splitIntoParts(items)) {
    await sendPartToMember(app, slackUserId, part, unidade);
  }
};

// Envia uma parte (uma única mensagem) por DM para um membro específico
const sendPartToMember = async (app, slackUserId, part, unidade) => {
  const payload = buildAlertPayload(part.items, unidade, part);

  // Tenta postar diretamente
  try {
    await app.client.chat.postMessage({
      channel: slackUserId,
      text: payload.text,
      blocks: payload.blocks
    });
    return;
  } catch (postErr) {
    const errCode = postErr?.data?.error;
    console.warn(`postMessage direto falhou para ${slackUserId}:`, errCode || postErr.message || postErr);
  }

  // Fallback: conversations.open
  if (app.client?.conversations?.open) {
    try {
      const conv = await app.client.conversations.open({ users: slackUserId });
      const channelId = conv?.channel?.id;
      if (channelId) {
        await app.client.chat.postMessage({
          channel: channelId,
          text: payload.text,
          blocks: payload.blocks
        });
        return;
      }
    } catch (openErr) {
      console.error(`conversations.open falhou para ${slackUserId}:`, openErr?.data?.error || openErr.message || openErr);
    }
  }

  // Fallback legacy: im.open
  if (app.client?.im?.open) {
    try {
      const conv2 = await app.client.im.open({ user: slackUserId });
      const channelId2 = conv2?.channel?.id;
      if (channelId2) {
        await app.client.chat.postMessage({
          channel: channelId2,
          text: payload.text,
          blocks: payload.blocks
        });
        return;
      }
    } catch (imErr) {
      console.error(`im.open falhou para ${slackUserId}:`, imErr?.data?.error || imErr.message || imErr);
    }
  }

  throw new Error('Não foi possível abrir canal/DM para o usuário');
};

module.exports = {
  scheduleNotifications,
  runNotificationJob,
  selectAlertsByUnit,
  buildAlertPayload,
  sendAlertsToMember,
  ALERT_DAYS
};
