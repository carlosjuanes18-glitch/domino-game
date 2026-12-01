// server-storage.js - Almacenamiento persistente para Jugadores, Amigos, Invitaciones y Push
const fs = require('fs');
const path = require('path');
const webpush = require('web-push');
const googleSheets = require('./google-sheets-storage');

const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'persistence.json');
const VAPID_FILE = path.join(DATA_DIR, 'vapid.json');
const ROOMS_FILE = path.join(DATA_DIR, 'rooms.json');

// Asegurar que exista la carpeta data
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// Inicializar claves VAPID para Web Push (persistentes en servidor)
let vapidKeys = { publicKey: '', privateKey: '' };
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  vapidKeys = {
    publicKey: process.env.VAPID_PUBLIC_KEY,
    privateKey: process.env.VAPID_PRIVATE_KEY
  };
} else if (fs.existsSync(VAPID_FILE)) {
  try {
    vapidKeys = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'));
  } catch (e) {
    console.error('Error leyendo vapid.json, regenerando...', e);
    vapidKeys = webpush.generateVAPIDKeys();
    fs.writeFileSync(VAPID_FILE, JSON.stringify(vapidKeys, null, 2), 'utf8');
  }
} else {
  vapidKeys = webpush.generateVAPIDKeys();
  fs.writeFileSync(VAPID_FILE, JSON.stringify(vapidKeys, null, 2), 'utf8');
}

webpush.setVapidDetails(
  'mailto:contacto@domino-game.com',
  vapidKeys.publicKey,
  vapidKeys.privateKey
);

// Estructura de base de datos en memoria sincronizada atómicamente a disco
let db = {
  users: {},            // { [playerId]: { id, name, avatar, token, createdAt, lastSeen } }
  friends: [],          // [ { user1, user2, createdAt } ]
  friendRequests: [],   // [ { id, fromId, toId, status: 'pending'|'accepted'|'rejected', createdAt } ]
  invitations: [],      // [ { id, fromId, toId, roomId, status: 'pending'|'accepted'|'rejected'|'expired', createdAt, expiresAt } ]
  pushSubscriptions: {} // { [playerId]: [ subObj ] }
};

function loadDatabase() {
  if (fs.existsSync(DB_FILE)) {
    try {
      const data = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      db = {
        users: data.users || {},
        friends: data.friends || [],
        friendRequests: data.friendRequests || [],
        invitations: data.invitations || [],
        pushSubscriptions: data.pushSubscriptions || {}
      };
    } catch (e) {
      console.error('Error al cargar persistence.json:', e);
    }
  }
}

loadDatabase();

function saveDatabase() {
  try {
    const tmpFile = DB_FILE + '.tmp';
    fs.writeFileSync(tmpFile, JSON.stringify(db, null, 2), 'utf8');
    fs.renameSync(tmpFile, DB_FILE);
  } catch (e) {
    console.error('Error guardando base de datos persistente:', e);
  }
}

// ----------------- Gestión de Usuarios / Identidad -----------------
function upsertUser(playerId, token, name, avatar) {
  if (playerId && typeof playerId === 'object') {
    const opts = playerId;
    playerId = opts.playerId || opts.id;
    token = opts.token || opts.playerToken;
    name = opts.name || opts.playerName;
    avatar = opts.avatar;
  }
  if (!playerId) return null;
  const now = Date.now();
  if (!db.users[playerId]) {
    db.users[playerId] = {
      id: playerId,
      token: token || ('tok_' + Math.random().toString(36).substring(2, 12)),
      name: name || 'Jugador',
      avatar: avatar || 'avatar1',
      createdAt: now,
      lastSeen: now
    };
  } else {
    // Si ya existe, verificar token si se proporciona
    if (name) db.users[playerId].name = name;
    if (avatar) db.users[playerId].avatar = avatar;
    if (token && !db.users[playerId].token) db.users[playerId].token = token;
    db.users[playerId].lastSeen = now;
  }
  saveDatabase();
  return db.users[playerId];
}

function getUser(playerId) {
  return db.users[playerId] || null;
}

// ----------------- Gestión de Amistades -----------------
function areFriends(idA, idB) {
  if (!idA || !idB || idA === idB) return false;
  return db.friends.some(f =>
    (f.user1 === idA && f.user2 === idB) || (f.user1 === idB && f.user2 === idA)
  );
}

function getFriendsList(playerId) {
  const result = [];
  db.friends.forEach(f => {
    let friendId = null;
    let fallbackName = '';
    if (f.user1 === playerId) {
      friendId = f.user2;
      fallbackName = f.name2 || f.name1;
    } else if (f.user2 === playerId) {
      friendId = f.user1;
      fallbackName = f.name1 || f.name2;
    }

    if (friendId) {
      const u = db.users[friendId];
      result.push({
        id: friendId,
        name: (u && u.name) ? u.name : (fallbackName || ('Amigo (' + friendId.slice(-4) + ')')),
        avatar: (u && u.avatar) ? u.avatar : 'avatar1',
        since: f.createdAt || Date.now(),
        lastSeen: (u && u.lastSeen) ? u.lastSeen : 0
      });
    }
  });
  return result;
}

function removeFriend(idA, idB) {
  if (!idA || !idB) return { ok: false, error: 'Identificadores inválidos' };
  const initialLen = db.friends.length;
  db.friends = db.friends.filter(f =>
    !((f.user1 === idA && f.user2 === idB) || (f.user1 === idB && f.user2 === idA))
  );
  if (db.friends.length < initialLen) {
    saveDatabase();
    if (googleSheets.isConfigured()) {
      googleSheets.removeFriendship(idA, idB).catch(err => {
        console.warn('[Google Sheets] Error al eliminar amistad:', err.message);
      });
    }
    return { ok: true, removed: true, idA, idB };
  }
  return { ok: false, error: 'No se encontró la amistad' };
}

function sendFriendRequest(fromId, toId, fromName, toName) {
  if (!fromId || !toId || fromId === toId) {
    return { ok: false, error: 'No puedes enviarte solicitud a ti mismo' };
  }

  // Si el usuario destino o remitente no existen aún en memoria (por reinicio de servidor), creamos stubs seguros
  if (!db.users[toId]) {
    db.users[toId] = {
      id: toId,
      name: toName || ('Jugador ' + toId.slice(-4)),
      avatar: 'avatar1',
      createdAt: Date.now(),
      lastSeen: Date.now()
    };
  } else if (toName && (!db.users[toId].name || db.users[toId].name === 'Jugador')) {
    db.users[toId].name = toName;
  }

  if (!db.users[fromId]) {
    db.users[fromId] = {
      id: fromId,
      name: fromName || ('Jugador ' + fromId.slice(-4)),
      avatar: 'avatar1',
      createdAt: Date.now(),
      lastSeen: Date.now()
    };
  } else if (fromName && (!db.users[fromId].name || db.users[fromId].name === 'Jugador')) {
    db.users[fromId].name = fromName;
  }

  if (areFriends(fromId, toId)) {
    return { ok: false, error: 'Ya son amigos' };
  }

  // Verificar si ya existe solicitud pendiente en esta dirección
  const existing = db.friendRequests.find(r =>
    r.fromId === fromId && r.toId === toId && r.status === 'pending'
  );
  if (existing) {
    return { ok: false, error: 'Ya tienes una solicitud pendiente para este jugador' };
  }

  // Si el otro usuario ya me había enviado solicitud pendiente, aceptarla de inmediato
  const reciprocal = db.friendRequests.find(r =>
    r.fromId === toId && r.toId === fromId && r.status === 'pending'
  );
  if (reciprocal) {
    reciprocal.status = 'accepted';
    reciprocal.acceptedAt = Date.now();
    const nameA = db.users[fromId]?.name || fromName || '';
    const nameB = db.users[toId]?.name || toName || '';
    db.friends.push({ user1: fromId, user2: toId, name1: nameA, name2: nameB, createdAt: Date.now() });
    saveDatabase();
    if (googleSheets.isConfigured()) {
      googleSheets.addFriendship(fromId, toId, nameA, nameB).catch(err => {
        console.warn('[Google Sheets] Error al registrar amistad:', err.message);
      });
    }
    return { ok: true, autoAccepted: true, friend: db.users[toId] };
  }

  const req = {
    id: 'freq_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
    fromId,
    toId,
    status: 'pending',
    createdAt: Date.now()
  };
  db.friendRequests.push(req);
  saveDatabase();
  return { ok: true, request: req };
}

function getPendingRequests(playerId) {
  return db.friendRequests
    .filter(r => r.toId === playerId && r.status === 'pending')
    .map(r => {
      const sender = db.users[r.fromId] || { name: 'Amigo', avatar: 'avatar1' };
      return {
        id: r.id,
        fromId: r.fromId,
        fromName: sender.name,
        fromAvatar: sender.avatar,
        createdAt: r.createdAt
      };
    });
}

function respondFriendRequest(requestId, recipientId, action) {
  const req = db.friendRequests.find(r => r.id === requestId);
  if (!req) {
    return { ok: false, error: 'Solicitud no encontrada' };
  }
  if (req.toId !== recipientId) {
    return { ok: false, error: 'No tienes autorización para responder a esta solicitud' };
  }
  if (req.status !== 'pending') {
    return { ok: false, error: 'Esta solicitud ya fue respondida' };
  }

  if (action === 'accept') {
    req.status = 'accepted';
    req.acceptedAt = Date.now();
    const nameA = db.users[req.fromId]?.name || '';
    const nameB = db.users[req.toId]?.name || '';
    if (!areFriends(req.fromId, req.toId)) {
      db.friends.push({
        user1: req.fromId,
        user2: req.toId,
        name1: nameA,
        name2: nameB,
        createdAt: Date.now()
      });
    }
    saveDatabase();
    if (googleSheets.isConfigured()) {
      googleSheets.addFriendship(req.fromId, req.toId, nameA, nameB).catch(err => {
        console.warn('[Google Sheets] Error al registrar amistad:', err.message);
      });
    }
    return {
      ok: true,
      action: 'accepted',
      senderId: req.fromId,
      recipientId: req.toId,
      sender: db.users[req.fromId],
      recipient: db.users[req.toId]
    };
  } else {
    req.status = 'rejected';
    req.rejectedAt = Date.now();
    saveDatabase();
    return { ok: true, action: 'rejected', senderId: req.fromId, recipientId: req.toId };
  }
}

// Restauración y re-inyección de amistad (usado por caché de cliente y Google Sheets)
function restoreFriendship(idA, idB, nameA, nameB) {
  if (!idA || !idB || idA === idB) return false;
  if (!areFriends(idA, idB)) {
    db.friends.push({
      user1: idA,
      user2: idB,
      name1: nameA || '',
      name2: nameB || '',
      createdAt: Date.now()
    });

    if (!db.users[idA]) {
      db.users[idA] = {
        id: idA,
        name: nameA || ('Jugador ' + idA.slice(-4)),
        avatar: 'avatar1',
        createdAt: Date.now(),
        lastSeen: Date.now()
      };
    } else if (nameA && (!db.users[idA].name || db.users[idA].name === 'Jugador')) {
      db.users[idA].name = nameA;
    }

    if (!db.users[idB]) {
      db.users[idB] = {
        id: idB,
        name: nameB || ('Jugador ' + idB.slice(-4)),
        avatar: 'avatar1',
        createdAt: Date.now(),
        lastSeen: Date.now()
      };
    } else if (nameB && (!db.users[idB].name || db.users[idB].name === 'Jugador')) {
      db.users[idB].name = nameB;
    }

    saveDatabase();

    if (googleSheets.isConfigured()) {
      googleSheets.addFriendship(idA, idB, nameA, nameB).catch(err => {
        console.warn('[Google Sheets] Error al registrar amistad restaurada:', err.message);
      });
    }
    return true;
  }
  return false;
}

// Sincronizar conjunto de amigos reportados por la caché local del navegador
function restoreCachedFriends(playerId, cachedFriends) {
  if (!playerId || !Array.isArray(cachedFriends)) return 0;
  const user = db.users[playerId] || { name: 'Jugador' };
  let restored = 0;
  cachedFriends.forEach(cf => {
    if (cf && cf.id && cf.id !== playerId) {
      if (restoreFriendship(playerId, cf.id, user.name, cf.name)) {
        restored++;
      }
    }
  });
  return restored;
}

// ----------------- Gestión de Invitaciones a Partida -----------------
function createGameInvitation(fromId, toId, roomId) {
  if (fromId && typeof fromId === 'object') {
    const opts = fromId;
    fromId = opts.fromId;
    toId = opts.toId;
    roomId = opts.roomId;
  }
  if (!fromId || !toId || fromId === toId) {
    return { ok: false, error: 'Datos de invitación inválidos' };
  }
  const now = Date.now();
  // Limpiar invitaciones vencidas
  db.invitations = db.invitations.filter(i => i.expiresAt > now);

  // Comprobar si ya hay una invitación pendiente idéntica reciente
  const existing = db.invitations.find(i =>
    i.fromId === fromId && i.toId === toId && i.roomId === roomId && i.status === 'pending'
  );
  if (existing) {
    return { ok: true, invitation: existing, alreadySent: true };
  }

  const inv = {
    id: 'inv_' + now + '_' + Math.random().toString(36).substring(2, 7),
    fromId,
    toId,
    roomId,
    status: 'pending',
    createdAt: now,
    expiresAt: now + (15 * 60 * 1000) // 15 minutos de vigencia
  };
  db.invitations.push(inv);
  saveDatabase();
  return { ok: true, invitation: inv };
}

function getPendingInvitations(playerId) {
  const now = Date.now();
  return db.invitations
    .filter(i => i.toId === playerId && i.status === 'pending' && i.expiresAt > now)
    .map(i => {
      const sender = db.users[i.fromId] || { name: 'Amigo', avatar: 'avatar1' };
      return {
        id: i.id,
        fromId: i.fromId,
        fromName: sender.name,
        fromAvatar: sender.avatar,
        roomId: i.roomId,
        createdAt: i.createdAt,
        expiresAt: i.expiresAt
      };
    });
}

function getInvitation(inviteId) {
  return db.invitations.find(i => i.id === inviteId) || null;
}

function markInvitationAbandoned(inviteId) {
  const inv = db.invitations.find(i => i.id === inviteId);
  if (inv) {
    inv.status = 'abandoned';
    saveDatabase();
    return true;
  }
  return false;
}

function expireInvitationsFromSender(fromId, roomId) {
  let changed = false;
  if (!Array.isArray(db.invitations)) return;
  db.invitations.forEach(inv => {
    if (inv.fromId === fromId && (!roomId || inv.roomId === roomId) && inv.status === 'pending') {
      inv.status = 'abandoned';
      changed = true;
    }
  });
  if (changed) saveDatabase();
}

function respondInvitation(inviteId, playerId, action) {
  const inv = db.invitations.find(i => i.id === inviteId);
  if (!inv) return { ok: false, error: 'Invitación no encontrada' };
  if (inv.toId !== playerId) return { ok: false, error: 'No autorizado' };
  if (inv.expiresAt < Date.now()) {
    inv.status = 'expired';
    saveDatabase();
    return { ok: false, error: 'La invitación ha caducado' };
  }
  if (inv.status !== 'pending') {
    return { ok: false, error: 'La invitación ya fue respondida' };
  }

  inv.status = action === 'accept' ? 'accepted' : 'rejected';
  saveDatabase();
  return { ok: true, status: inv.status, roomId: inv.roomId, fromId: inv.fromId };
}

// ----------------- Web Push Subscriptions -----------------
function savePushSubscription(playerId, subscription) {
  if (!playerId || !subscription || !subscription.endpoint) return;
  if (!db.pushSubscriptions) db.pushSubscriptions = {};
  if (!db.pushSubscriptions[playerId]) {
    db.pushSubscriptions[playerId] = [];
  }
  // Actualizar si ya existía el mismo endpoint o añadir si es nuevo
  const existingIdx = db.pushSubscriptions[playerId].findIndex(s => s.endpoint === subscription.endpoint);
  if (existingIdx !== -1) {
    db.pushSubscriptions[playerId][existingIdx] = subscription;
  } else {
    db.pushSubscriptions[playerId].push(subscription);
  }
  // Remover este endpoint de otros IDs previos en el mismo dispositivo
  Object.keys(db.pushSubscriptions).forEach(pId => {
    if (pId !== playerId && Array.isArray(db.pushSubscriptions[pId])) {
      db.pushSubscriptions[pId] = db.pushSubscriptions[pId].filter(s => s.endpoint !== subscription.endpoint);
    }
  });
  saveDatabase();
  console.log(`[Push] Suscripción guardada para ${playerId}. Dispositivos activos: ${db.pushSubscriptions[playerId].length}`);

  // Persistir en Google Sheets para sobrevivir reinicios y despliegues en Render
  if (googleSheets.isConfigured()) {
    googleSheets.savePushSubscription(playerId, subscription).catch(err => {
      console.warn('[Push] No se pudo respaldar suscripción en Google Sheets:', err.message);
    });
  }
}

let lastPushSheetSyncAt = 0;
async function syncPushSubscriptionsFromGoogleSheets(force = false) {
  if (!googleSheets.isConfigured()) return { synced: 0, reason: 'not_configured' };
  const now = Date.now();
  if (!force && (now - lastPushSheetSyncAt) < 15000) {
    return { synced: 0, skipped: true };
  }
  lastPushSheetSyncAt = now;
  try {
    const sheetMap = await googleSheets.loadPushSubscriptions();
    if (!db.pushSubscriptions) db.pushSubscriptions = {};
    let added = 0;
    Object.keys(sheetMap).forEach(pId => {
      const subs = sheetMap[pId];
      if (!Array.isArray(subs) || subs.length === 0) return;
      if (!db.pushSubscriptions[pId]) db.pushSubscriptions[pId] = [];
      subs.forEach(sub => {
        if (sub && sub.endpoint && !db.pushSubscriptions[pId].some(s => s.endpoint === sub.endpoint)) {
          db.pushSubscriptions[pId].push(sub);
          added++;
        }
      });
    });
    if (added > 0) {
      saveDatabase();
      console.log(`[Google Sheets] Sincronizadas ${added} suscripciones Web Push desde Google Sheets.`);
    }
    return { synced: added };
  } catch (err) {
    console.error('[Google Sheets] Error sincronizando PushSubscriptions:', err.message);
    return { synced: 0, error: err.message };
  }
}

async function sendPushNotification(playerId, payload) {
  let subs = db.pushSubscriptions ? db.pushSubscriptions[playerId] : null;
  if ((!subs || subs.length === 0) && googleSheets.isConfigured()) {
    // Reintentar cargar desde Google Sheets por si el servidor se reinició recientemente
    await syncPushSubscriptionsFromGoogleSheets(true);
    subs = db.pushSubscriptions ? db.pushSubscriptions[playerId] : null;
  }
  if (!subs || subs.length === 0) {
    console.log(`[Push] Sin dispositivos suscritos para jugador ${playerId}`);
    return false;
  }

  const toRemove = [];
  let sentAny = false;

  for (let i = 0; i < subs.length; i++) {
    const sub = subs[i];
    try {
      await webpush.sendNotification(sub, JSON.stringify(payload), {
        TTL: 3600,
        urgency: 'high'
      });
      sentAny = true;
      console.log(`[Push] Notificación enviada con éxito a ${playerId}`);
    } catch (err) {
      // 404 o 410 indica suscripción expirada o desinstalada
      if (err.statusCode === 404 || err.statusCode === 410) {
        toRemove.push(sub.endpoint);
      } else {
        console.warn(`Error enviando WebPush a ${playerId}:`, err.message || err);
      }
    }
  }

  if (toRemove.length > 0) {
    db.pushSubscriptions[playerId] = subs.filter(s => !toRemove.includes(s.endpoint));
    saveDatabase();
    if (googleSheets.isConfigured()) {
      toRemove.forEach(ep => {
        googleSheets.removePushSubscription(ep).catch(() => {});
      });
    }
  }
  return sentAny;
}

// ----------------- Persistencia de Salas Activas -----------------
function saveRoomsToDisk(roomsMap) {
  try {
    const serialized = [];
    roomsMap.forEach((room, roomId) => {
      // Guardar salas que estén en juego o esperando con jugadores
      if (room.players && room.players.length > 0) {
        // Clonar quitando timers o referencias circulares
        const safeRoom = {
          ...room,
          cleanupTimer: undefined,
          disconnectTimer: undefined,
          reconnectGraceTimer: undefined
        };
        serialized.push(safeRoom);
      }
    });
    const tmp = ROOMS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(serialized, null, 2), 'utf8');
    fs.renameSync(tmp, ROOMS_FILE);
  } catch (e) {
    console.error('Error guardando salas en disco:', e);
  }
}

function loadRoomsFromDisk() {
  if (fs.existsSync(ROOMS_FILE)) {
    try {
      const data = JSON.parse(fs.readFileSync(ROOMS_FILE, 'utf8'));
      if (Array.isArray(data)) {
        return data;
      }
    } catch (e) {
      console.error('Error cargando salas desde disco:', e);
    }
  }
  return [];
}

async function syncFriendshipsFromGoogleSheets() {
  if (!googleSheets.isConfigured()) return { synced: 0, reason: 'not_configured' };
  try {
    const sheetFriends = await googleSheets.loadFriendships();
    let newCount = 0;
    sheetFriends.forEach(sf => {
      const exists = db.friends.some(f =>
        (f.user1 === sf.user1 && f.user2 === sf.user2) ||
        (f.user1 === sf.user2 && f.user2 === sf.user1)
      );
      if (!exists) {
        db.friends.push({
          user1: sf.user1,
          user2: sf.user2,
          name1: sf.name1 || '',
          name2: sf.name2 || '',
          createdAt: sf.createdAt || Date.now()
        });
        newCount++;
      } else {
        // Actualizar nombres si estaban vacíos
        const match = db.friends.find(f =>
          (f.user1 === sf.user1 && f.user2 === sf.user2) ||
          (f.user1 === sf.user2 && f.user2 === sf.user1)
        );
        if (match) {
          if (!match.name1 && sf.name1) match.name1 = sf.name1;
          if (!match.name2 && sf.name2) match.name2 = sf.name2;
        }
      }
      // Asegurar que existan perfiles de usuario en memoria
      const name1 = sf.name1 || ('Jugador ' + sf.user1.slice(-4));
      const name2 = sf.name2 || ('Jugador ' + sf.user2.slice(-4));
      if (!db.users[sf.user1]) {
        db.users[sf.user1] = {
          id: sf.user1,
          name: name1,
          avatar: 'avatar1',
          createdAt: sf.createdAt || Date.now(),
          lastSeen: Date.now()
        };
      } else if (!db.users[sf.user1].name || db.users[sf.user1].name === 'Jugador') {
        db.users[sf.user1].name = name1;
      }

      if (!db.users[sf.user2]) {
        db.users[sf.user2] = {
          id: sf.user2,
          name: name2,
          avatar: 'avatar1',
          createdAt: sf.createdAt || Date.now(),
          lastSeen: Date.now()
        };
      } else if (!db.users[sf.user2].name || db.users[sf.user2].name === 'Jugador') {
        db.users[sf.user2].name = name2;
      }
    });

    if (newCount > 0) {
      saveDatabase();
      console.log(`[Google Sheets] Sincronizadas ${newCount} amistades desde Google Sheets.`);
    }
    return { synced: newCount, total: db.friends.length };
  } catch (err) {
    console.error('[Google Sheets] Error al sincronizar amistades:', err.message);
    return { synced: 0, error: err.message };
  }
}

module.exports = {
  vapidKeys,
  upsertUser,
  getUser,
  areFriends,
  getFriendsList,
  removeFriend,
  sendFriendRequest,
  getPendingRequests,
  respondFriendRequest,
  restoreFriendship,
  restoreCachedFriends,
  createGameInvitation,
  getPendingInvitations,
  getInvitation,
  markInvitationAbandoned,
  expireInvitationsFromSender,
  respondInvitation,
  savePushSubscription,
  sendPushNotification,
  syncPushSubscriptionsFromGoogleSheets,
  saveRoomsToDisk,
  loadRoomsFromDisk,
  syncFriendshipsFromGoogleSheets,
  googleSheets,
  getDb: () => db
};
