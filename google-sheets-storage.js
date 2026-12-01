// google-sheets-storage.js - Módulo de persistencia de Amistades en Google Sheets
const { google } = require('googleapis');

const SCOPES = ['https://www.googleapis.com/auth/spreadsheets'];
const HEADER_ROW = ['player_id', 'friend_id', 'created_at', 'player_name', 'friend_name'];
const PUSH_SHEET_TITLE = 'PushSubscriptions';
const PUSH_HEADER_ROW = ['player_id', 'endpoint', 'subscription_json', 'updated_at'];

let cachedSheetId = null;
let cachedPushSheetId = null;

function isConfigured() {
  return Boolean(
    process.env.GOOGLE_SPREADSHEET_ID &&
    process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL &&
    process.env.GOOGLE_PRIVATE_KEY
  );
}

function getSheetsClient() {
  const email = (process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || '').trim();
  let key = (process.env.GOOGLE_PRIVATE_KEY || '').trim();
  if (!email || !key) return null;

  // Manejar comillas accidentales en variables de entorno de Render
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    key = key.slice(1, -1);
  }

  // Manejar saltos de línea escapados en variables de entorno de Render
  if (key.includes('\\n')) {
    key = key.replace(/\\n/g, '\n');
  }

  const auth = new google.auth.JWT({
    email,
    key,
    scopes: SCOPES
  });

  return google.sheets({ version: 'v4', auth });
}

async function getFirstSheetId(sheets, spreadsheetId) {
  if (cachedSheetId !== null) return cachedSheetId;
  try {
    const meta = await sheets.spreadsheets.get({ spreadsheetId });
    if (meta.data.sheets && meta.data.sheets.length > 0) {
      cachedSheetId = meta.data.sheets[0].properties.sheetId || 0;
      return cachedSheetId;
    }
  } catch (err) {
    console.warn('[Google Sheets] No se pudo obtener sheetId, usando 0 por defecto:', err.message);
  }
  cachedSheetId = 0;
  return 0;
}

// Asegurar que la fila de encabezados exista en la hoja
async function ensureHeaders() {
  if (!isConfigured()) return false;
  try {
    const sheets = getSheetsClient();
    const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;

    const res = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: 'A1:E1'
    });

    if (!res.data.values || res.data.values.length === 0 || !res.data.values[0][0]) {
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: 'A1:E1',
        valueInputOption: 'USER_ENTERED',
        requestBody: { values: [HEADER_ROW] }
      });
      console.log('[Google Sheets] Encabezados inicializados correctamente en la hoja.');
    }
    return true;
  } catch (err) {
    console.error('[Google Sheets] Error al verificar encabezados:', err.message);
    return false;
  }
}

// Cargar todas las amistades registradas en la hoja
async function loadFriendships() {
  if (!isConfigured()) return [];
  try {
    await ensureHeaders();
    const sheets = getSheetsClient();
    const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;

    const res = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: 'A2:E'
    });

    const rows = res.data.values;
    if (!rows || rows.length === 0) return [];

    const friendships = [];
    rows.forEach(r => {
      const u1 = r[0] ? String(r[0]).trim() : '';
      const u2 = r[1] ? String(r[1]).trim() : '';
      if (u1 && u2 && u1 !== u2) {
        let ts = Date.now();
        if (r[2]) {
          const parsed = Date.parse(r[2]);
          if (!isNaN(parsed)) ts = parsed;
        }
        friendships.push({
          user1: u1,
          user2: u2,
          createdAt: ts,
          name1: r[3] || '',
          name2: r[4] || ''
        });
      }
    });

    return friendships;
  } catch (err) {
    console.error('[Google Sheets] Error al cargar amistades:', err.message);
    return [];
  }
}

// Agregar una amistad en Google Sheets (evitando duplicados)
async function addFriendship(idA, idB, nameA, nameB) {
  if (!isConfigured() || !idA || !idB || idA === idB) return { ok: false };
  try {
    await ensureHeaders();
    const sheets = getSheetsClient();
    const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;

    // Verificar si ya existe en la hoja para evitar duplicados
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: 'A2:B'
    });

    const rows = res.data.values || [];
    const alreadyExists = rows.some(r => {
      const u1 = r[0] ? String(r[0]).trim() : '';
      const u2 = r[1] ? String(r[1]).trim() : '';
      return (u1 === idA && u2 === idB) || (u1 === idB && u2 === idA);
    });

    if (alreadyExists) {
      return { ok: true, alreadyExisted: true };
    }

    const newRow = [
      idA,
      idB,
      new Date().toISOString(),
      nameA || '',
      nameB || ''
    ];

    await sheets.spreadsheets.values.append({
      spreadsheetId,
      range: 'A2:E',
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [newRow] }
    });

    console.log(`[Google Sheets] Amistad registrada: ${idA} <-> ${idB}`);
    return { ok: true, created: true };
  } catch (err) {
    console.error('[Google Sheets] Error al registrar amistad:', err.message);
    return { ok: false, error: err.message };
  }
}

// Eliminar una amistad de Google Sheets
async function removeFriendship(idA, idB) {
  if (!isConfigured() || !idA || !idB) return { ok: false };
  try {
    const sheets = getSheetsClient();
    const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;

    const res = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: 'A:B'
    });

    const rows = res.data.values;
    if (!rows || rows.length <= 1) return { ok: false, error: 'Hoja vacía' };

    // Buscar las filas coincidentes (desde el final hacia el inicio para eliminar correctamente)
    const matchingIndices = [];
    for (let i = 1; i < rows.length; i++) {
      const u1 = rows[i][0] ? String(rows[i][0]).trim() : '';
      const u2 = rows[i][1] ? String(rows[i][1]).trim() : '';
      if ((u1 === idA && u2 === idB) || (u1 === idB && u2 === idA)) {
        matchingIndices.push(i);
      }
    }

    if (matchingIndices.length === 0) {
      return { ok: false, error: 'Amistad no encontrada en la hoja' };
    }

    const sheetId = await getFirstSheetId(sheets, spreadsheetId);

    // Eliminar filas de abajo hacia arriba para no alterar los índices
    const requests = matchingIndices.reverse().map(rowIndex => ({
      deleteDimension: {
        range: {
          sheetId: sheetId,
          dimension: 'ROWS',
          startIndex: rowIndex,
          endIndex: rowIndex + 1
        }
      }
    }));

    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests }
    });

    console.log(`[Google Sheets] Amistad eliminada de la hoja: ${idA} <-> ${idB}`);
    return { ok: true, removed: true };
  } catch (err) {
    console.error('[Google Sheets] Error al eliminar amistad:', err.message);
    return { ok: false, error: err.message };
  }
}

// ----------------- Persistencia de Suscripciones Web Push en Google Sheets -----------------
async function ensurePushSheet() {
  if (!isConfigured()) return false;
  try {
    const sheets = getSheetsClient();
    const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;

    if (cachedPushSheetId === null) {
      const meta = await sheets.spreadsheets.get({ spreadsheetId });
      const existing = (meta.data.sheets || []).find(s => s.properties && s.properties.title === PUSH_SHEET_TITLE);
      if (existing) {
        cachedPushSheetId = existing.properties.sheetId;
      } else {
        const addRes = await sheets.spreadsheets.batchUpdate({
          spreadsheetId,
          requestBody: {
            requests: [
              { addSheet: { properties: { title: PUSH_SHEET_TITLE } } }
            ]
          }
        });
        const replies = addRes.data.replies || [];
        cachedPushSheetId = replies[0]?.addSheet?.properties?.sheetId ?? null;
        console.log(`[Google Sheets] Pestaña '${PUSH_SHEET_TITLE}' creada automáticamente.`);
      }
    }

    const headerRes = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${PUSH_SHEET_TITLE}!A1:D1`
    });
    if (!headerRes.data.values || headerRes.data.values.length === 0 || !headerRes.data.values[0][0]) {
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `${PUSH_SHEET_TITLE}!A1:D1`,
        valueInputOption: 'USER_ENTERED',
        requestBody: { values: [PUSH_HEADER_ROW] }
      });
    }
    return true;
  } catch (err) {
    console.error('[Google Sheets] Error verificando pestaña PushSubscriptions:', err.message);
    return false;
  }
}

async function loadPushSubscriptions() {
  if (!isConfigured()) return {};
  try {
    const ready = await ensurePushSheet();
    if (!ready) return {};
    const sheets = getSheetsClient();
    const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;

    const res = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${PUSH_SHEET_TITLE}!A2:D`
    });

    const rows = res.data.values || [];
    const map = {};
    rows.forEach(r => {
      const playerId = r[0] ? String(r[0]).trim() : '';
      const rawJson = r[2] ? String(r[2]).trim() : '';
      if (!playerId || !rawJson) return;
      try {
        const sub = JSON.parse(rawJson);
        if (sub && sub.endpoint) {
          if (!map[playerId]) map[playerId] = [];
          if (!map[playerId].some(s => s.endpoint === sub.endpoint)) {
            map[playerId].push(sub);
          }
        }
      } catch (e) {}
    });
    return map;
  } catch (err) {
    console.error('[Google Sheets] Error cargando PushSubscriptions:', err.message);
    return {};
  }
}

async function savePushSubscription(playerId, subscription) {
  if (!isConfigured() || !playerId || !subscription || !subscription.endpoint) return { ok: false };
  try {
    const ready = await ensurePushSheet();
    if (!ready) return { ok: false };
    const sheets = getSheetsClient();
    const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;

    const res = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${PUSH_SHEET_TITLE}!A2:B`
    });
    const rows = res.data.values || [];
    const endpoint = String(subscription.endpoint).trim();
    const rowData = [playerId, endpoint, JSON.stringify(subscription), new Date().toISOString()];

    let existingRowIndex = -1;
    for (let i = 0; i < rows.length; i++) {
      const rowEp = rows[i][1] ? String(rows[i][1]).trim() : '';
      if (rowEp === endpoint) {
        existingRowIndex = i;
        break;
      }
    }

    if (existingRowIndex !== -1) {
      const sheetRowNum = existingRowIndex + 2;
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `${PUSH_SHEET_TITLE}!A${sheetRowNum}:D${sheetRowNum}`,
        valueInputOption: 'RAW',
        requestBody: { values: [rowData] }
      });
    } else {
      await sheets.spreadsheets.values.append({
        spreadsheetId,
        range: `${PUSH_SHEET_TITLE}!A2:D`,
        valueInputOption: 'RAW',
        requestBody: { values: [rowData] }
      });
    }
    return { ok: true };
  } catch (err) {
    console.error('[Google Sheets] Error guardando PushSubscription:', err.message);
    return { ok: false, error: err.message };
  }
}

async function removePushSubscription(endpoint) {
  if (!isConfigured() || !endpoint) return { ok: false };
  try {
    const ready = await ensurePushSheet();
    if (!ready || cachedPushSheetId === null) return { ok: false };
    const sheets = getSheetsClient();
    const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;

    const res = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${PUSH_SHEET_TITLE}!A:B`
    });
    const rows = res.data.values || [];
    const targetEp = String(endpoint).trim();
    const matchingIndices = [];
    for (let i = 1; i < rows.length; i++) {
      const ep = rows[i][1] ? String(rows[i][1]).trim() : '';
      if (ep === targetEp) matchingIndices.push(i);
    }
    if (matchingIndices.length === 0) return { ok: true };

    const requests = matchingIndices.reverse().map(rowIndex => ({
      deleteDimension: {
        range: {
          sheetId: cachedPushSheetId,
          dimension: 'ROWS',
          startIndex: rowIndex,
          endIndex: rowIndex + 1
        }
      }
    }));
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests }
    });
    return { ok: true, removed: matchingIndices.length };
  } catch (err) {
    console.error('[Google Sheets] Error eliminando PushSubscription:', err.message);
    return { ok: false, error: err.message };
  }
}

module.exports = {
  isConfigured,
  ensureHeaders,
  loadFriendships,
  addFriendship,
  removeFriendship,
  ensurePushSheet,
  loadPushSubscriptions,
  savePushSubscription,
  removePushSubscription
};
