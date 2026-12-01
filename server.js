const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const storage = require('./server-storage');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  pingInterval: 20000,
  pingTimeout: 300000, // 5 minutos de tolerancia para que no se desconecte en celulares
  connectionStateRecovery: {
    maxDisconnectionDuration: 10 * 60 * 1000 // 10 minutos de recuperación de sesión
  }
});

const PORT = process.env.PORT || 3000;

app.use(express.json());

// Control de caché para garantizar scripts actualizados y almacenar audios en caché local para no consumir datos
app.use((req, res, next) => {
  if (req.path.startsWith('/audio/') || req.path.startsWith('/images/')) {
    res.set('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
    res.set('Accept-Ranges', 'bytes');
  } else {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
  }
  next();
});

// REST APIs para Amigos, Invitaciones y Web Push
app.get('/api/vapid-key', (req, res) => {
  res.json({ publicKey: storage.vapidKeys.publicKey });
});

app.post('/api/push/subscribe', (req, res) => {
  const { playerId, subscription } = req.body;
  if (!playerId || !subscription) return res.status(400).json({ error: 'Faltan datos' });
  storage.savePushSubscription(playerId, subscription);
  res.json({ ok: true });
});

app.get('/api/storage-status', (req, res) => {
  const isConfigured = Boolean(storage.googleSheets && storage.googleSheets.isConfigured());
  const db = storage.getDb ? storage.getDb() : {};
  res.json({
    googleSheetsConfigured: isConfigured,
    totalUsers: Object.keys(db.users || {}).length,
    totalFriendships: (db.friends || []).length
  });
});

app.get('/api/user/:playerId', (req, res) => {
  const user = storage.getUser(req.params.playerId);
  if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });
  res.json({ id: user.id, name: user.name, avatar: user.avatar });
});

app.get('/api/friends/:playerId', (req, res) => {
  const friends = storage.getFriendsList(req.params.playerId);
  res.json({ friends });
});

app.post('/api/friends/remove', (req, res) => {
  const { playerId, friendId } = req.body || {};
  const result = storage.removeFriend(playerId, friendId);
  if (result.ok) {
    notifyUser(playerId, 'friends_updated');
    notifyUser(friendId, 'friends_updated');
  }
  res.json(result);
});

app.get('/api/friend-requests/:playerId', (req, res) => {
  const requests = storage.getPendingRequests(req.params.playerId);
  res.json({ requests });
});

app.get('/api/invitations/:playerId', (req, res) => {
  const invitations = storage.getPendingInvitations(req.params.playerId);
  res.json({ invitations });
});

app.use(express.static(path.join(__dirname, 'public'), {
  etag: true,
  setHeaders: (res, filePath) => {
    if (filePath.includes(path.sep + 'audio' + path.sep) || filePath.includes(path.sep + 'images' + path.sep)) {
      res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
      res.setHeader('Accept-Ranges', 'bytes');
    } else {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
  }
}));

// Funciones para obtener fecha y hora en la zona horaria local de México (Veracruz / CDMX)
function getMexicoDateTime() {
  return new Date().toLocaleString('es-MX', {
    timeZone: 'America/Mexico_City',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true
  });
}

function getMexicoTime() {
  return new Date().toLocaleTimeString('es-MX', {
    timeZone: 'America/Mexico_City',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true
  });
}

// Generar todas las 28 fichas del dominó tradicional doble-6
function generateDominoSet() {
  const tiles = [];
  for (let i = 0; i <= 6; i++) {
    for (let j = i; j <= 6; j++) {
      tiles.push({ left: i, right: j, id: `${i}-${j}` });
    }
  }
  return tiles;
}

function shuffle(array) {
  const arr = [...array];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Almacén de salas activas (recuperadas de almacenamiento persistente en disco si se reinicia el servidor)
const rooms = new Map();
try {
  const savedRooms = storage.loadRoomsFromDisk();
  if (savedRooms && savedRooms.length > 0) {
    savedRooms.forEach(r => {
      // Si la sala estaba finalizada o sin jugadores, resetearla limpia a 'waiting'
      if (r.status === 'session_finished' || !r.players || r.players.length === 0) {
        r.status = 'waiting';
        r.players = [];
        r.board = [];
      } else if (r.players) {
        r.players.forEach(p => {
          if (!p.isBot) {
            p.isDisconnected = true;
            p.socketId = null;
          }
        });
      }
      rooms.set(r.id, r);
    });
    console.log(`Recuperadas ${rooms.size} salas persistentes de disco.`);
  }
} catch (e) {
  console.error('Error restaurando salas de disco:', e);
}

// Mapeo de sockets y usuarios para comunicación directa y Web Push
const userSockets = new Map(); // playerId -> Set(socket.id)
const socketToPlayerId = new Map(); // socket.id -> playerId

function notifyUser(playerId, event, data) {
  const sockIds = userSockets.get(playerId);
  if (sockIds && sockIds.size > 0) {
    sockIds.forEach(sid => {
      io.to(sid).emit(event, data);
    });
  }
}

function createInitialRoom(roomId, hostSocketId) {
  return {
    id: roomId,
    hostId: hostSocketId,
    status: 'waiting', // 'waiting', 'playing', 'round_end'
    maxPlayers: 2, // 2 por defecto (el anfitrión puede cambiar a 3 o 4)
    round: 0,
    gameRate: 5, // Valor de cada partida ganada (pesos)
    penaltyPerPass: 1, // Valor de aportación / penalización por cada paso (monedas/puntos)
    players: [], // { socketId, id, playerId, clientId, name, avatar, seat, isBot, ready, hand: [], passesTotal: 0, passesRound: 0, forcedPassesTotal: 0, forcedPassesRound: 0, wins: 0, losses: 0, hasLeft: false, points: 0, isDisconnected: false }
    board: [], // Fichas jugadas en la mesa
    leftEnd: null,
    rightEnd: null,
    currentTurnSeat: 0,
    consecutivePasses: 0,
    starterSeat: 0,
    history: [], // Historial de partidas del cuaderno
    log: [],
    lastActionId: null,
    lastTilePlayedBy: null,
    passTransactions: [], // { round, timestamp, payerSeat, payerName, forcerSeat, forcerName, amount }
    inviteAccepted: false
  };
}

function getSafeRoomData(room, requesterSocketId) {
  const reqPlayerId = socketToPlayerId.get(requesterSocketId);
  const disconnectedSeatWaiting = room.players.find(p => p.seat === room.currentTurnSeat && p.isDisconnected)?.seat;
  return {
    id: room.id,
    hostId: room.hostId,
    status: room.status,
    maxPlayers: room.maxPlayers || 2,
    round: room.round,
    gameRate: (typeof room.gameRate === 'number') ? room.gameRate : 5,
    penaltyPerPass: (typeof room.penaltyPerPass === 'number') ? room.penaltyPerPass : 1,
    board: room.board,
    leftEnd: room.leftEnd,
    rightEnd: room.rightEnd,
    currentTurnSeat: room.currentTurnSeat,
    consecutivePasses: room.consecutivePasses,
    history: room.history,
    finalBalance: room.finalBalance || null,
    disconnectedSeatWaiting: (disconnectedSeatWaiting !== undefined) ? disconnectedSeatWaiting : null,
    lastTilePlayedBy: room.lastTilePlayedBy || null,
    passTransactions: room.passTransactions || [],
    inviteAccepted: !!room.inviteAccepted,
    players: room.players.map(p => ({
      id: p.id,
      playerId: p.playerId || p.clientId,
      name: p.name,
      avatar: p.avatar,
      seat: p.seat,
      isBot: p.isBot,
      ready: p.ready,
      tileCount: p.hand ? p.hand.length : 0,
      passesTotal: p.passesTotal || 0,
      passesRound: p.passesRound || 0,
      forcedPassesTotal: p.forcedPassesTotal || 0,
      forcedPassesRound: p.forcedPassesRound || 0,
      wins: p.wins || 0,
      losses: p.losses || 0,
      hasLeft: p.hasLeft || false,
      points: p.points || 0,
      isDisconnected: p.isDisconnected || false,
      disconnectedAt: p.disconnectedAt || null,
      // Solo enviamos la mano si es el jugador solicitante (por socketId o playerId verificado)
      hand: (p.socketId === requesterSocketId || (reqPlayerId && p.playerId && p.playerId === reqPlayerId)) ? p.hand : undefined
    }))
  };
}

function broadcastRoom(room) {
  room.players.forEach(p => {
    if (!p.isBot) {
      let targetSocketId = p.socketId;
      // Si el socketId guardado no está vivo, buscar en los sockets activos del jugador
      if ((!targetSocketId || !io.sockets.sockets.has(targetSocketId)) && p.playerId) {
        const liveSet = userSockets.get(p.playerId);
        if (liveSet && liveSet.size > 0) {
          targetSocketId = Array.from(liveSet)[liveSet.size - 1];
          p.socketId = targetSocketId;
          p.isDisconnected = false;
        }
      }
      if (targetSocketId && io.sockets.sockets.has(targetSocketId)) {
        io.to(targetSocketId).emit('room_update', getSafeRoomData(room, targetSocketId));
      }
    }
  });
}

function startRound(room) {
  const activePlayers = room.players.filter(p => !p.hasLeft);
  if (activePlayers.length < 2) {
    room.status = 'waiting';
    broadcastRoom(room);
    return;
  }

  room.round += 1;
  room.status = 'playing';
  room.inviteAccepted = false;
  room.board = [];
  room.leftEnd = null;
  room.rightEnd = null;
  room.consecutivePasses = 0;
  room.lastTilePlayedBy = null;

  // Limpiar manos previas
  room.players.forEach(p => { p.hand = []; p.passesRound = 0; p.forcedPassesRound = 0; });

  // Barajar y repartir 7 fichas a cada participante activo (modalidad Bloqueo sin pozo)
  const deck = shuffle(generateDominoSet());
  activePlayers.forEach((p, idx) => {
    p.hand = deck.slice(idx * 7, (idx + 1) * 7);
    p.passesRound = 0;
    p.forcedPassesRound = 0;
  });

  // Determinar quién inicia:
  // En ronda 1: Quien tenga el doble más alto en mano (preferente [6-6])
  // En rondas siguientes: El ganador de la ronda anterior
  let startingSeat = activePlayers[0].seat;
  if (room.round === 1) {
    let highestDouble = -1;
    activePlayers.forEach(p => {
      (p.hand || []).forEach(t => {
        if (t.left === t.right && t.left > highestDouble) {
          highestDouble = t.left;
          startingSeat = p.seat;
        }
      });
    });

    // Si nadie tuviese dobles, se toma la ficha con mayor suma de puntos
    if (highestDouble === -1) {
      let maxPips = -1;
      activePlayers.forEach(p => {
        (p.hand || []).forEach(t => {
          const sum = t.left + t.right;
          if (sum > maxPips) {
            maxPips = sum;
            startingSeat = p.seat;
          }
        });
      });
    }
  } else {
    if (room.starterSeat !== undefined && activePlayers.some(p => p.seat === room.starterSeat)) {
      startingSeat = room.starterSeat;
    } else {
      startingSeat = activePlayers[0].seat;
    }
  }

  room.currentTurnSeat = startingSeat;
  room.starterSeat = startingSeat;

  broadcastRoom(room);
  checkBotTurn(room);
}

function getPlayableTiles(hand, leftEnd, rightEnd) {
  if (leftEnd === null || rightEnd === null) return [...hand]; // Primera jugada
  const lEnd = Number(leftEnd);
  const rEnd = Number(rightEnd);
  return (hand || []).filter(t =>
    Number(t.left) === lEnd || Number(t.right) === lEnd ||
    Number(t.left) === rEnd || Number(t.right) === rEnd
  );
}

function checkBotTurn(room) {
  if (room.status !== 'playing') return;
  const currentP = room.players.find(p => p.seat === room.currentTurnSeat);
  if (!currentP || !currentP.isBot) return;

  const delay = Math.floor(Math.random() * 600) + 700;
  setTimeout(() => {
    if (room.status !== 'playing') return;
    const playable = getPlayableTiles(currentP.hand, room.leftEnd, room.rightEnd);

    if (playable.length > 0) {
      playable.sort((a, b) => {
        const aIsDouble = a.left === a.right ? 10 : 0;
        const bIsDouble = b.left === b.right ? 10 : 0;
        return (b.left + b.right + bIsDouble) - (a.left + a.right + aIsDouble);
      });
      const tileToPlay = playable[0];

      let side = 'right';
      if (room.leftEnd === null) {
        side = 'root';
      } else {
        const canLeft = (tileToPlay.left === room.leftEnd || tileToPlay.right === room.leftEnd);
        const canRight = (tileToPlay.left === room.rightEnd || tileToPlay.right === room.rightEnd);
        if (canLeft && canRight) {
          side = Math.random() > 0.5 ? 'left' : 'right';
        } else if (canLeft) {
          side = 'left';
        } else {
          side = 'right';
        }
      }

      handlePlayTile(room, currentP, tileToPlay.id, side);
    } else {
      handlePassTurn(room, currentP);
    }
  }, delay);
}

function handlePlayTile(room, player, tileId, side, fallbackLeft, fallbackRight, actionId) {
  if (actionId && room.lastActionId === actionId) {
    return true;
  }
  let tileIndex = player.hand.findIndex(t => t.id === tileId);
  if (tileIndex === -1 && tileId) {
    const parts = String(tileId).split('-');
    if (parts.length === 2) {
      const l = parseInt(parts[0]);
      const r = parseInt(parts[1]);
      tileIndex = player.hand.findIndex(t =>
        (t.left === l && t.right === r) || (t.left === r && t.right === l)
      );
    }
  }
  if (tileIndex === -1 && fallbackLeft !== undefined && fallbackRight !== undefined) {
    tileIndex = player.hand.findIndex(t =>
      (t.left === fallbackLeft && t.right === fallbackRight) ||
      (t.left === fallbackRight && t.right === fallbackLeft)
    );
  }
  if (tileIndex === -1) return false;
  const tile = player.hand[tileIndex];

  let placedTile = null;

  if (room.board.length === 0) {
    placedTile = {
      id: tile.id,
      left: tile.left,
      right: tile.right,
      playedBy: player.name,
      seat: player.seat,
      isDouble: tile.left === tile.right,
      side: 'root'
    };
    room.leftEnd = tile.left;
    room.rightEnd = tile.right;
    room.board.push(placedTile);
  } else {
    // Failsafe de seguridad: si el cliente pidió un extremo pero solo cabe en el otro, acomodar sin rechazar
    const fitsLeft = (tile.right === room.leftEnd || tile.left === room.leftEnd);
    const fitsRight = (tile.left === room.rightEnd || tile.right === room.rightEnd);

    if (side === 'left' && !fitsLeft && fitsRight) {
      side = 'right';
    } else if (side === 'right' && !fitsRight && fitsLeft) {
      side = 'left';
    }

    if (side === 'left') {
      let orientedLeft, orientedRight;
      if (tile.right === room.leftEnd) {
        orientedLeft = tile.left;
        orientedRight = tile.right;
      } else if (tile.left === room.leftEnd) {
        orientedLeft = tile.right;
        orientedRight = tile.left;
      } else {
        return false;
      }
      placedTile = {
        id: tile.id,
        left: orientedLeft,
        right: orientedRight,
        playedBy: player.name,
        seat: player.seat,
        isDouble: tile.left === tile.right,
        side: 'left'
      };
      room.leftEnd = orientedLeft;
      room.board.unshift(placedTile);
    } else {
      let orientedLeft, orientedRight;
      if (tile.left === room.rightEnd) {
        orientedLeft = tile.left;
        orientedRight = tile.right;
      } else if (tile.right === room.rightEnd) {
        orientedLeft = tile.right;
        orientedRight = tile.left;
      } else {
        return false;
      }
      placedTile = {
        id: tile.id,
        left: orientedLeft,
        right: orientedRight,
        playedBy: player.name,
        seat: player.seat,
        isDouble: tile.left === tile.right,
        side: 'right'
      };
      room.rightEnd = orientedRight;
      room.board.push(placedTile);
    }
  }

  // Quitar la ficha de la mano del jugador
  player.hand.splice(tileIndex, 1);
  room.consecutivePasses = 0;
  room.lastTilePlayedBy = {
    seat: player.seat,
    name: player.name
  };

  // Determinar quién será el siguiente jugador activo
  const activePlayers = room.players.filter(p => !p.hasLeft);
  const sorted = [...activePlayers].sort((a, b) => a.seat - b.seat);
  const currentIdx = sorted.findIndex(p => p.seat === player.seat);
  const nextPlayer = (currentIdx !== -1)
    ? sorted[(currentIdx + 1) % sorted.length]
    : sorted[0];

  // Verificar si la jugada deja al siguiente jugador sin fichas para tirar (lo hace pasar)
  const nextCanPlay = nextPlayer && nextPlayer.hand && nextPlayer.hand.some(t =>
    t.left === room.leftEnd || t.right === room.leftEnd ||
    t.left === room.rightEnd || t.right === room.rightEnd
  );
  const forcedNextPlayerToPass = (
    player.hand.length > 0 &&
    nextPlayer &&
    nextPlayer.seat !== player.seat &&
    !nextCanPlay
  );

  // Detectar si los extremos quedan con números iguales (Bomba de puntas iguales)
  // Requiere que haya al menos 2 fichas en el tablero y que el jugador no haya ganado la partida
  const isBombEnds = (player.hand.length > 0 && room.board.length >= 2 && room.leftEnd !== null && room.rightEnd !== null && room.leftEnd === room.rightEnd);

  io.to(room.id).emit('tile_played', {
    seat: player.seat,
    playerName: player.name,
    tile: placedTile,
    remainingTiles: player.hand.length,
    leftEnd: room.leftEnd,
    rightEnd: room.rightEnd,
    isBombEnds: isBombEnds,
    bombNumber: isBombEnds ? room.leftEnd : null,
    forcedPass: forcedNextPlayerToPass,
    forcedPlayerName: forcedNextPlayerToPass ? nextPlayer.name : null,
    forcedPlayerSeat: forcedNextPlayerToPass ? nextPlayer.seat : null
  });

  // Verificar si el jugador hizo ¡DOMINÓ!
  if (player.hand.length === 0) {
    handleRoundEnd(room, {
      type: 'domino',
      winnerSeat: player.seat,
      winnerName: player.name
    });
    return true;
  }

  storage.saveRoomsToDisk(rooms);
  // Siguiente turno rotativo entre jugadores activos
  advanceTurnToNextActive(room);
  return true;
}

function advanceTurnToNextActive(room) {
  const activePlayers = room.players.filter(p => !p.hasLeft);
  if (activePlayers.length < 2) {
    const soleWinner = activePlayers[0];
    if (soleWinner) {
      handleRoundEnd(room, {
        type: 'surrender',
        winnerSeat: soleWinner.seat,
        winnerName: soleWinner.name,
        surrenderedBy: 'Abandono del rival'
      });
    }
    return;
  }

  // Ordenar por número de asiento y avanzar cíclicamente al siguiente jugador activo
  const sorted = [...activePlayers].sort((a, b) => a.seat - b.seat);
  const currentIdx = sorted.findIndex(p => p.seat === room.currentTurnSeat);
  const nextPlayer = (currentIdx !== -1)
    ? sorted[(currentIdx + 1) % sorted.length]
    : sorted[0];

  room.currentTurnSeat = nextPlayer.seat;

  broadcastRoom(room);
  checkBotTurn(room);
}

function handlePassTurn(room, player) {
  player.passesTotal = (player.passesTotal || 0) + 1;
  player.passesRound = (player.passesRound || 0) + 1;
  room.consecutivePasses += 1;

  // REGLA: Los pases se pagan ÚNICAMENTE a la persona que hizo pasar a la otra persona
  // Quien tiró la última ficha antes de este pase es quien provocó el pase
  const forcer = room.lastTilePlayedBy;
  let forcerPlayer = null;
  if (forcer && forcer.seat !== player.seat) {
    forcerPlayer = room.players.find(p => p.seat === forcer.seat);
    if (forcerPlayer) {
      forcerPlayer.forcedPassesTotal = (forcerPlayer.forcedPassesTotal || 0) + 1;
      forcerPlayer.forcedPassesRound = (forcerPlayer.forcedPassesRound || 0) + 1;
    }

    if (!room.passTransactions) room.passTransactions = [];
    room.passTransactions.push({
      round: room.round,
      timestamp: getMexicoTime(),
      payerSeat: player.seat,
      payerName: player.name,
      forcerSeat: forcer.seat,
      forcerName: forcer.name,
      amount: (typeof room.penaltyPerPass === 'number') ? room.penaltyPerPass : 1
    });
  }

  io.to(room.id).emit('player_passed', {
    seat: player.seat,
    playerName: player.name,
    forcerSeat: forcer ? forcer.seat : null,
    forcerName: forcer ? forcer.name : null,
    passesTotal: player.passesTotal,
    consecutivePasses: room.consecutivePasses
  });

  // Si todos los jugadores activos pasan consecutivamente, el juego está TRANCA / BLOQUEADO
  const activePlayers = room.players.filter(p => !p.hasLeft);
  if (room.consecutivePasses >= activePlayers.length) {
    handleTranca(room);
    return;
  }

  // Siguiente turno
  advanceTurnToNextActive(room);
}

function handleTranca(room) {
  let minPoints = 9999;
  let winnerSeat = 0;
  let handPoints = [];

  const activePlayers = room.players.filter(p => !p.hasLeft);
  activePlayers.forEach(p => {
    const sum = (p.hand || []).reduce((acc, t) => acc + t.left + t.right, 0);
    handPoints.push({ seat: p.seat, name: p.name, points: sum });
    if (sum < minPoints) {
      minPoints = sum;
      winnerSeat = p.seat;
    }
  });

  const winner = room.players.find(p => p.seat === winnerSeat);

  handleRoundEnd(room, {
    type: 'tranca',
    winnerSeat: winner ? winner.seat : 0,
    winnerName: winner ? winner.name : 'Jugador',
    closedBySeat: room.lastTilePlayedBy ? room.lastTilePlayedBy.seat : null,
    closedByName: room.lastTilePlayedBy ? room.lastTilePlayedBy.name : null,
    handPoints
  });
}

function handleRoundEnd(room, outcome) {
  room.status = 'round_end';
  const winner = room.players.find(p => p.seat === outcome.winnerSeat);
  if (winner) {
    winner.wins = (winner.wins || 0) + 1;
    room.starterSeat = winner.seat;
  }

  // Sumar derrota a los jugadores activos que no ganaron
  room.players.forEach(p => {
    if (winner && p.seat !== winner.seat && !p.hasLeft) {
      p.losses = (p.losses || 0) + 1;
    }
  });

  let totalRemainingPips = 0;
  const playerStatsRound = room.players.map(p => {
    const pips = (p.hand || []).reduce((acc, t) => acc + t.left + t.right, 0);
    totalRemainingPips += pips;
    const handTiles = (p.hand || []).map(t => ({ left: t.left, right: t.right }));
    const handText = handTiles.length > 0 ? handTiles.map(t => `[${t.left}|${t.right}]`).join(' ') : '0 fichas (¡Dominó!)';
    return {
      seat: p.seat,
      name: p.name,
      remainingPips: pips,
      remainingTiles: handTiles.length,
      passesRound: p.passesRound || 0,
      passesTotal: p.passesTotal || 0,
      forcedPassesRound: p.forcedPassesRound || 0,
      forcedPassesTotal: p.forcedPassesTotal || 0,
      hand: handTiles,
      handText: handText,
      isWinner: winner ? p.seat === winner.seat : false,
      isSurrender: outcome.surrenderedBy === p.name
    };
  });

  if (winner) {
    winner.points = (winner.points || 0) + totalRemainingPips;
  }

  const firstTile = room.board.length > 0 ? room.board[0] : null;
  const starterPlayer = room.players.find(p => p.seat === room.starterSeat);
  const starterDesc = firstTile
    ? `${firstTile.playedBy} [${firstTile.left}|${firstTile.right}]`
    : (starterPlayer ? starterPlayer.name : '---');

  const roundRecord = {
    round: room.round,
    timestamp: getMexicoTime(),
    timestampMs: Date.now(),
    type: outcome.type,
    winnerSeat: outcome.winnerSeat,
    winnerName: outcome.winnerName || 'Empate',
    surrenderedBy: outcome.surrenderedBy,
    starter: starterDesc,
    totalTilesPlayed: room.board.length,
    pointsAwarded: totalRemainingPips,
    playerStats: playerStatsRound
  };
  room.history.push(roundRecord);

  io.to(room.id).emit('round_ended', {
    outcome,
    roundRecord,
    roomData: getSafeRoomData(room, null)
  });

  broadcastRoom(room);
}

function calculateSessionBalance(room) {
  const gameRate = (typeof room.gameRate === 'number' && !isNaN(room.gameRate) && room.gameRate >= 0) ? room.gameRate : 5;
  const penaltyPerPass = (typeof room.penaltyPerPass === 'number' && !isNaN(room.penaltyPerPass) && room.penaltyPerPass >= 0) ? room.penaltyPerPass : 1;
  const players = room.players.map(p => ({
    id: p.id,
    name: p.name,
    avatar: p.avatar,
    seat: p.seat,
    isBot: p.isBot,
    wins: p.wins || 0,
    losses: p.losses || 0,
    passesTotal: p.passesTotal || 0,
    forcedPassesTotal: p.forcedPassesTotal || 0,
    points: p.points || 0,
    hasLeft: p.hasLeft || false
  }));

  // 1. Balance de Victorias (Ordenados de mayor a menor victorias)
  const rankedByWins = [...players].sort((a, b) => {
    if (b.wins !== a.wins) return b.wins - a.wins;
    if (a.passesTotal !== b.passesTotal) return a.passesTotal - b.passesTotal;
    return b.points - a.points;
  });

  const champion = rankedByWins[0];
  const isDraw = rankedByWins.length > 1 && rankedByWins[0].wins === rankedByWins[1].wins && rankedByWins[0].wins > 0;

  // Diferencias de juegos ganados
  const winDifferences = [];
  for (let i = 0; i < rankedByWins.length; i++) {
    for (let j = i + 1; j < rankedByWins.length; j++) {
      const pA = rankedByWins[i];
      const pB = rankedByWins[j];
      const diff = pA.wins - pB.wins;
      const money = diff * gameRate;
      winDifferences.push({
        leader: pA.name,
        follower: pB.name,
        leaderWins: pA.wins,
        followerWins: pB.wins,
        diffWins: diff,
        amount: money,
        summaryText: diff > 0
          ? `${pA.name} superó a ${pB.name} por ${diff} juego(s) (${pA.wins} vs ${pB.wins}) ➔ $${money} pesos por victorias ($${gameRate} c/u)`
          : `${pA.name} y ${pB.name} empataron con ${pA.wins} victoria(s) ($0 pesos)`
      });
    }
  }

  // 2. Balance de Pasos y Dinero Extra
  // REGLA SOLICITADA: Los pases se pagan ÚNICAMENTE a la persona que hizo pasar a la otra persona
  const passTransactions = room.passTransactions || [];
  const directPasses = {};
  players.forEach(p1 => {
    directPasses[p1.name] = {};
    players.forEach(p2 => {
      directPasses[p1.name][p2.name] = 0;
    });
  });

  passTransactions.forEach(t => {
    if (t.forcerName && t.payerName && directPasses[t.forcerName] && directPasses[t.forcerName][t.payerName] !== undefined) {
      directPasses[t.forcerName][t.payerName] += 1;
    }
  });

  // Ranking ordenado por mejor rendimiento en pases (más pases provocados a otros y menos pases sufridos)
  const rankedByPasses = [...players].sort((a, b) => {
    const netA = (a.forcedPassesTotal || 0) - (a.passesTotal || 0);
    const netB = (b.forcedPassesTotal || 0) - (b.passesTotal || 0);
    return netB - netA;
  });

  const passSettlements = [];
  for (let i = 0; i < players.length; i++) {
    for (let j = i + 1; j < players.length; j++) {
      const pA = players[i];
      const pB = players[j];
      const aForcedB = directPasses[pA.name] ? (directPasses[pA.name][pB.name] || 0) : 0;
      const bForcedA = directPasses[pB.name] ? (directPasses[pB.name][pA.name] || 0) : 0;
      const diff = aForcedB - bForcedA;
      const amount = Math.abs(diff) * penaltyPerPass;

      if (diff > 0) {
        passSettlements.push({
          receiver: pA.name,
          payer: pB.name,
          aForcedB,
          bForcedA,
          diffPasses: diff,
          amount,
          summaryText: bForcedA > 0
            ? `${pB.name} paga $${amount} pesos a ${pA.name} (${pA.name} hizo pasar ${aForcedB} vez/veces a ${pB.name}; ${pB.name} hizo pasar ${bForcedA} vez/veces a ${pA.name}; neto: ${diff} pase(s) a $${penaltyPerPass} c/u)`
            : `${pB.name} paga $${amount} pesos a ${pA.name} (${pA.name} hizo pasar ${aForcedB} vez/veces a ${pB.name} a $${penaltyPerPass} c/u)`
        });
      } else if (diff < 0) {
        passSettlements.push({
          receiver: pB.name,
          payer: pA.name,
          aForcedB,
          bForcedA,
          diffPasses: Math.abs(diff),
          amount,
          summaryText: aForcedB > 0
            ? `${pA.name} paga $${amount} pesos a ${pB.name} (${pB.name} hizo pasar ${bForcedA} vez/veces a ${pA.name}; ${pA.name} hizo pasar ${aForcedB} vez/veces a ${pB.name}; neto: ${Math.abs(diff)} pase(s) a $${penaltyPerPass} c/u)`
            : `${pA.name} paga $${amount} pesos a ${pB.name} (${pB.name} hizo pasar ${bForcedA} vez/veces a ${pA.name} a $${penaltyPerPass} c/u)`
        });
      } else if (aForcedB > 0) {
        passSettlements.push({
          receiver: 'Ambos',
          payer: 'Ambos',
          aForcedB,
          bForcedA,
          diffPasses: 0,
          amount: 0,
          summaryText: `${pA.name} y ${pB.name} quedaron a mano en pases (ambos se hicieron pasar ${aForcedB} vez/veces)`
        });
      }
    }
  }

  // 3. Resumen financiero total consolidado (Juegos $5 pesos + Pases $1 peso pagados solo a quien hizo pasar)
  const netFinancialSummary = players.map(p => {
    let winNet = 0;
    players.forEach(other => {
      if (other.name !== p.name) {
        winNet += (p.wins - other.wins) * gameRate;
      }
    });

    let passNet = 0;
    players.forEach(other => {
      if (other.name !== p.name) {
        const iForcedOther = directPasses[p.name] ? (directPasses[p.name][other.name] || 0) : 0;
        const otherForcedMe = directPasses[other.name] ? (directPasses[other.name][p.name] || 0) : 0;
        passNet += (iForcedOther - otherForcedMe) * penaltyPerPass;
      }
    });

    const grandTotal = winNet + passNet;

    return {
      name: p.name,
      avatar: p.avatar,
      wins: p.wins,
      losses: p.losses,
      passesTotal: p.passesTotal,
      forcedPassesTotal: p.forcedPassesTotal || 0,
      points: p.points,
      winNet,
      passNet,
      grandTotal
    };
  });

  // 4. Instrucción Directa y Definitiva de Pago en Pesos:
  // "que diga la persona que tiene que pagarle la cantidad que se acumuló a la otra persona en pesos"
  const finalPayments = [];
  let primaryPaymentHeadline = '';
  let primaryPaymentBreakdown = '';

  if (players.length === 2) {
    const pA = netFinancialSummary[0];
    const pB = netFinancialSummary[1];
    const aForcedB = directPasses[pA.name] ? (directPasses[pA.name][pB.name] || 0) : 0;
    const bForcedA = directPasses[pB.name] ? (directPasses[pB.name][pA.name] || 0) : 0;
    const passDiffAB = aForcedB - bForcedA;

    if (pA.grandTotal > pB.grandTotal) {
      // pB le paga a pA
      const totalAmount = pA.grandTotal;
      const winPart = (pA.wins - pB.wins) * gameRate;
      const passPart = pA.passNet;
      primaryPaymentHeadline = `${pB.name} debe pagarle $${totalAmount} pesos a ${pA.name}`;

      let passText = '';
      if (passPart > 0) {
        passText = `+ $${passPart} pesos por ${passDiffAB} pase(s) que le provocó (${aForcedB} vs ${bForcedA} a $${penaltyPerPass} c/u)`;
      } else if (passPart < 0) {
        passText = `- $${Math.abs(passPart)} pesos que le descontó por ${Math.abs(passDiffAB)} pase(s) que ${pB.name} le provocó a ${pA.name}`;
      } else {
        passText = `+ $0 pesos de pases (quedaron a mano en pases)`;
      }

      primaryPaymentBreakdown = `Desglose: $${winPart} pesos por ${pA.wins - pB.wins} juego(s) ganados de ventaja ($${gameRate} c/u) ${passText}`;
      finalPayments.push({
        payer: pB.name,
        receiver: pA.name,
        amount: totalAmount,
        winPart,
        passPart,
        summaryText: primaryPaymentHeadline,
        breakdownText: primaryPaymentBreakdown
      });
    } else if (pB.grandTotal > pA.grandTotal) {
      // pA le paga a pB
      const totalAmount = pB.grandTotal;
      const winPart = (pB.wins - pA.wins) * gameRate;
      const passPart = pB.passNet;
      primaryPaymentHeadline = `${pA.name} debe pagarle $${totalAmount} pesos a ${pB.name}`;

      let passText = '';
      if (passPart > 0) {
        passText = `+ $${passPart} pesos por ${bForcedA - aForcedB} pase(s) que le provocó (${bForcedA} vs ${aForcedB} a $${penaltyPerPass} c/u)`;
      } else if (passPart < 0) {
        passText = `- $${Math.abs(passPart)} pesos que le descontó por ${Math.abs(bForcedA - aForcedB)} pase(s) que ${pA.name} le provocó a ${pB.name}`;
      } else {
        passText = `+ $0 pesos de pases (quedaron a mano en pases)`;
      }

      primaryPaymentBreakdown = `Desglose: $${winPart} pesos por ${pB.wins - pA.wins} juego(s) ganados de ventaja ($${gameRate} c/u) ${passText}`;
      finalPayments.push({
        payer: pA.name,
        receiver: pB.name,
        amount: totalAmount,
        winPart,
        passPart,
        summaryText: primaryPaymentHeadline,
        breakdownText: primaryPaymentBreakdown
      });
    } else {
      primaryPaymentHeadline = `Ambos jugadores quedaron a mano ($0 pesos). ¡Empate total!`;
      primaryPaymentBreakdown = `(Juegos: ${pA.wins} vs ${pB.wins} | Pases provocados: ${pA.name} causó ${aForcedB} vs ${pB.name} causó ${bForcedA})`;
      finalPayments.push({
        payer: 'Nadie',
        receiver: 'Nadie',
        amount: 0,
        summaryText: primaryPaymentHeadline,
        breakdownText: primaryPaymentBreakdown
      });
    }
  } else {
    // Para 3 o 4 jugadores: Liquidación directa de deudas por juegos y pases directos
    const debtors = netFinancialSummary.filter(p => p.grandTotal < 0).map(p => ({ ...p, owe: Math.abs(p.grandTotal) }));
    const creditors = netFinancialSummary.filter(p => p.grandTotal > 0).map(p => ({ ...p, claim: p.grandTotal }));

    let cIdx = 0;
    debtors.forEach(d => {
      while (d.owe > 0 && cIdx < creditors.length) {
        const c = creditors[cIdx];
        const pay = Math.min(d.owe, c.claim);
        if (pay > 0) {
          finalPayments.push({
            payer: d.name,
            receiver: c.name,
            amount: pay,
            summaryText: `${d.name} debe pagarle $${pay} pesos a ${c.name}`
          });
          d.owe -= pay;
          c.claim -= pay;
        }
        if (c.claim === 0) cIdx++;
      }
    });

    if (finalPayments.length > 0) {
      primaryPaymentHeadline = finalPayments.map(fp => fp.summaryText).join(' • ');
      primaryPaymentBreakdown = `(Valores de liquidación: Cada juego vale $${gameRate} pesos | Los pases se pagan a $${penaltyPerPass} peso solo a quien hizo pasar a la otra persona)`;
    } else {
      primaryPaymentHeadline = 'Todos los jugadores terminaron a mano ($0 pesos).';
      primaryPaymentBreakdown = '';
    }
  }

  return {
    roomId: room.id,
    finishedAt: getMexicoDateTime(),
    finishedAtIso: new Date().toISOString(),
    finishedAtMs: Date.now(),
    totalRounds: room.round,
    gameRate,
    penaltyPerPass,
    champion: champion ? champion.name : 'Nadie',
    isDraw,
    rankedByWins,
    rankedByPasses,
    winDifferences,
    passSettlements,
    netFinancialSummary,
    finalPayments,
    primaryPaymentHeadline,
    primaryPaymentBreakdown,
    history: (room.history && room.history.length > 0)
      ? room.history
      : (room.round > 0 ? [{
        round: room.round,
        timestamp: getMexicoTime(),
        timestampMs: Date.now(),
        type: 'domino',
        winnerName: champion ? champion.name : 'Ganador',
        winnerSeat: champion ? champion.seat : 0,
        starter: champion ? `${champion.name} [6|6]` : '---',
        totalTilesPlayed: room.board ? room.board.length : 14,
        pointsAwarded: champion ? champion.points : 0,
        playerStats: room.players.map(p => ({
          name: p.name,
          seat: p.seat,
          isWinner: champion && p.name === champion.name,
          passesRound: p.passesRound || p.passesTotal || 0,
          passesTotal: p.passesTotal || 0,
          remainingTiles: (champion && p.name === champion.name) ? 0 : (p.hand ? p.hand.length : 2),
          remainingPips: (champion && p.name === champion.name) ? 0 : (champion ? champion.points : 10),
          handText: (champion && p.name === champion.name) ? '0 fichas (¡Dominó!)' : (p.hand && p.hand.length > 0 ? p.hand.map(t => `[${t.left}|${t.right}]`).join(' ') : 'Fichas contadas en mesa'),
          isSurrender: false
        }))
      }] : [])
  };
}

// Configuración de WebSockets
io.on('connection', (socket) => {
  let currentRoomId = null;

  // Autenticación de perfil y sincronización de identidad persistente
  socket.on('auth_profile', ({ playerId, playerToken, playerName, avatar, cachedFriends }) => {
    if (!playerId) return;
    const user = storage.upsertUser(playerId, playerToken, playerName, avatar);

    if (Array.isArray(cachedFriends) && cachedFriends.length > 0) {
      storage.restoreCachedFriends(playerId, cachedFriends);
    }

    if (!userSockets.has(playerId)) userSockets.set(playerId, new Set());
    userSockets.get(playerId).add(socket.id);
    socketToPlayerId.set(socket.id, playerId);

    const friends = storage.getFriendsList(playerId).map(f => {
      const isOnline = userSockets.has(f.id) && userSockets.get(f.id).size > 0;
      let activeRoomId = null;
      rooms.forEach(r => {
        if (r.players && r.players.some(p => (p.playerId === f.id || p.clientId === f.id) && !p.hasLeft)) {
          activeRoomId = r.id;
        }
      });
      return {
        ...f,
        isOnline,
        activeRoomId
      };
    });

    const pendingRequests = storage.getPendingRequests(playerId);
    const pendingInvitations = storage.getPendingInvitations(playerId);

    // Si el jugador ya está en salas activas, actualizar su nombre y avatar
    if (playerName || avatar) {
      rooms.forEach(r => {
        const p = r.players.find(pl => (pl.playerId === playerId || pl.socketId === socket.id));
        if (p) {
          if (playerName) p.name = playerName;
          if (avatar) p.avatar = avatar;
          broadcastRoom(r);
        }
      });
    }

    socket.emit('sync_friends', {
      user: { id: user.id, name: user.name, avatar: user.avatar },
      friends,
      pendingRequests,
      pendingInvitations
    });
  });

  // Actualización de Nick y Avatar del jugador (permitir cambiar posteriormente)
  socket.on('update_profile', ({ playerId, playerName, avatar }) => {
    if (!playerId) return;
    const user = storage.upsertUser(playerId, null, playerName, avatar);

    // Actualizar datos del jugador en cualquier sala o lobby activo
    rooms.forEach(r => {
      const p = r.players.find(pl => (pl.playerId === playerId || pl.socketId === socket.id));
      if (p) {
        if (playerName) p.name = playerName;
        if (avatar) p.avatar = avatar;
        broadcastRoom(r);
      }
    });

    socket.emit('profile_updated', {
      ok: true,
      user: { id: user.id, name: user.name, avatar: user.avatar }
    });
  });

  // Restaurar amistades desde la caché persistente del navegador
  socket.on('restore_friends_cache', ({ playerId, cachedFriends }) => {
    if (!playerId || !Array.isArray(cachedFriends)) return;
    const restored = storage.restoreCachedFriends(playerId, cachedFriends);
    if (restored > 0) {
      notifyUser(playerId, 'friends_updated');
    }
  });

  // Enviar solicitud de amistad
  socket.on('send_friend_request', ({ fromId, toId, fromName, toName }) => {
    const result = storage.sendFriendRequest(fromId, toId, fromName, toName);
    socket.emit('friend_request_result', result);

    if (result.ok) {
      if (result.autoAccepted) {
        notifyUser(fromId, 'friends_updated');
        notifyUser(toId, 'friends_updated');
      } else {
        notifyUser(toId, 'friend_request_received', {
          request: result.request,
          from: storage.getUser(fromId)
        });

        // Enviar Web Push con el número de solicitudes en el icono de la app si no está activo
        const pendingCount = (storage.getPendingRequests(toId)?.length || 0) + (storage.getPendingInvitations(toId)?.length || 0);
        storage.sendPushNotification(toId, {
          title: '👥 Solicitud de amistad',
          body: `${fromName || 'Un jugador'} te ha enviado una solicitud de amistad en Dominó`,
          badge: pendingCount,
          data: { url: '/', tab: 'requests' }
        });
      }
    }
  });

  // Responder a solicitud de amistad (aceptar / rechazar)
  socket.on('respond_friend_request', ({ requestId, recipientId, playerId, action }) => {
    const effectiveRecipient = recipientId || playerId;
    const result = storage.respondFriendRequest(requestId, effectiveRecipient, action);
    socket.emit('respond_friend_request_result', result);

    if (result.ok) {
      notifyUser(result.senderId, 'friends_updated');
      notifyUser(result.recipientId, 'friends_updated');
      if (action === 'accept') {
        notifyUser(result.senderId, 'friend_request_accepted', result);
      }
    }
  });

  // Eliminar amigo mutuamente para ambos jugadores
  socket.on('remove_friend', ({ playerId, friendId }) => {
    if (!playerId || !friendId) return;
    const result = storage.removeFriend(playerId, friendId);
    socket.emit('remove_friend_result', result);

    if (result.ok) {
      notifyUser(playerId, 'friends_updated');
      notifyUser(friendId, 'friends_updated');
    }
  });

  // Sincronización directa de suscripción Web Push por Socket.io (respaldo adicional a REST)
  socket.on('sync_push_subscription', ({ playerId, subscription }) => {
    if (playerId && subscription && subscription.endpoint) {
      storage.savePushSubscription(playerId, subscription);
    }
  });

  // Invitar a un amigo a jugar
  socket.on('send_game_invite', async ({ fromId, toId, roomId, fromName, fromAvatar }) => {
    let sender = storage.getUser(fromId);
    if (!sender && fromId) {
      sender = storage.upsertUser(fromId, null, fromName || 'Amigo', fromAvatar || 'avatar_1');
    }
    if (!sender) return socket.emit('game_invite_result', { ok: false, error: 'Usuario remitente no encontrado' });

    let targetRoomId = (roomId || 'MESA-1').toUpperCase().trim();
    currentRoomId = targetRoomId;
    socket.join(targetRoomId);
    let room = rooms.get(targetRoomId);
    if (!room) {
      room = createInitialRoom(targetRoomId, socket.id);
      // Garantizar que el remitente que crea la invitación quede sentado como anfitrión en la mesa
      room.players.push({
        socketId: socket.id,
        playerId: fromId,
        clientId: socket.id,
        id: socket.id,
        name: sender.name || 'Jugador',
        avatar: sender.avatar || 'avatar_1',
        seat: 0,
        isBot: false,
        ready: false,
        hand: [],
        passesTotal: 0,
        passesRound: 0,
        wins: 0,
        points: 0,
        isDisconnected: false,
        disconnectedAt: null,
        lastSeen: Date.now()
      });
      room.hostId = socket.id;
      rooms.set(targetRoomId, room);
      storage.saveRoomsToDisk(rooms);
    } else {
      // Si la sala ya existía y está en espera, asegurar que el remitente esté sentado
      const senderInRoom = room.players.find(p => (fromId && p.playerId === fromId) || (socket.id && p.socketId === socket.id));
      if (!senderInRoom && room.status === 'waiting') {
        const takenSeats = room.players.map(p => p.seat);
        let freeSeat = 0;
        for (let s = 0; s < 4; s++) {
          if (!takenSeats.includes(s)) { freeSeat = s; break; }
        }
        room.players.push({
          socketId: socket.id,
          playerId: fromId,
          clientId: socket.id,
          id: socket.id,
          name: sender.name || 'Jugador',
          avatar: sender.avatar || 'avatar_1',
          seat: freeSeat,
          isBot: false,
          ready: false,
          hand: [],
          passesTotal: 0,
          passesRound: 0,
          wins: 0,
          points: 0,
          isDisconnected: false,
          disconnectedAt: null,
          lastSeen: Date.now()
        });
        if (!room.hostId) room.hostId = socket.id;
        storage.saveRoomsToDisk(rooms);
      }
    }

    const result = storage.createGameInvitation(fromId, toId, targetRoomId);
    socket.emit('game_invite_result', result);

    if (result.ok) {
      const invData = {
        invitation: result.invitation,
        fromName: sender.name,
        fromAvatar: sender.avatar,
        roomId: targetRoomId
      };

      const targetSockets = userSockets.get(toId);
      if (targetSockets && targetSockets.size > 0) {
        targetSockets.forEach(sockId => {
          io.to(sockId).emit('game_invitation_received', invData);
        });
      }

      // Enviar Web Push siempre (si la pestaña está cerrada o en segundo plano) con insignia numérica en el icono
      const pendingCount = Math.max(1, (storage.getPendingRequests(toId)?.length || 0) + (storage.getPendingInvitations(toId)?.length || 0));
      storage.sendPushNotification(toId, {
        title: '🀫 ¡Invitación a jugar Dominó!',
        body: `${sender.name} te ha invitado a jugar en la mesa ${targetRoomId}`,
        badge: pendingCount,
        data: {
          url: `/?room=${targetRoomId}&invite=${result.invitation.id}`,
          roomId: targetRoomId,
          inviteId: result.invitation.id
        }
      });
    }
  });

  // Responder a invitación de partida
  socket.on('respond_game_invite', ({ inviteId, playerId, action }) => {
    const inv = storage.getInvitation(inviteId);
    if (!inv) {
      return socket.emit('respond_game_invite_result', {
        ok: false,
        abandoned: true,
        inviteId,
        error: 'La otra persona ya abandonó la partida. Ya no es posible jugar con esta invitación.'
      });
    }

    if (action === 'accept') {
      // 1. Si la invitación ya caducó o fue respondida/abandonada
      if (inv.status !== 'pending' || inv.expiresAt < Date.now()) {
        storage.markInvitationAbandoned(inviteId);
        return socket.emit('respond_game_invite_result', {
          ok: false,
          abandoned: true,
          inviteId,
          error: 'La otra persona ya abandonó la partida. Ya no es posible jugar con esta invitación.'
        });
      }

      // 2. Comprobar si quien envió la invitación todavía está disponible y si la partida sigue activa
      const targetRoom = rooms.get(inv.roomId);
      const senderPlayer = targetRoom ? targetRoom.players.find(p => p.playerId === inv.fromId) : null;
      const senderSockets = userSockets.get(inv.fromId);
      const senderConnected = senderSockets && senderSockets.size > 0;
      const senderAvailable = targetRoom && senderPlayer && !senderPlayer.isDisconnected && !senderPlayer.hasLeft && senderConnected && (targetRoom.status === 'waiting' || targetRoom.status === 'playing');

      if (!targetRoom || !senderPlayer || !senderAvailable) {
        // La persona que invitó ya salió o la partida ya no existe
        storage.markInvitationAbandoned(inviteId);
        return socket.emit('respond_game_invite_result', {
          ok: false,
          abandoned: true,
          inviteId,
          error: 'La otra persona ya abandonó la partida. Ya no es posible jugar con esta invitación.'
        });
      }
    }

    const result = storage.respondInvitation(inviteId, playerId, action);
    if (result.ok && action === 'accept' && result.roomId) {
      const acceptedRoom = rooms.get(result.roomId);
      if (acceptedRoom && acceptedRoom.status === 'waiting') {
        acceptedRoom.inviteAccepted = true;
        io.to(result.roomId).emit('lobby_invite_accepted', {
          roomId: result.roomId,
          playerId,
          playerName: storage.getUser(playerId)?.name || 'Tu amigo'
        });
      }
    }
    socket.emit('respond_game_invite_result', { ...result, inviteId });

    if (result.ok && result.fromId) {
      notifyUser(result.fromId, 'game_invite_response', {
        inviteId,
        playerId,
        playerName: storage.getUser(playerId)?.name || 'Tu amigo',
        action
      });
    }
  });

  socket.on('join_room', ({ roomId, playerName, avatar, clientId, playerId, playerToken, forceReset, takeSeat, gameRate, penaltyValue, maxPlayers }) => {
    const formattedRoomId = (roomId || 'MESA-1').toUpperCase().trim();
    let room = rooms.get(formattedRoomId);

    const cleanName = (playerName || 'Jugador').trim();
    const effectiveClientId = clientId || socket.id;
    const effectivePlayerId = playerId || effectiveClientId;

    storage.upsertUser(effectivePlayerId, playerToken, cleanName, avatar);

    // Verificar si hay humanos activos conectados en la sala
    const hasLiveHumans = room && room.players.some(p => !p.isBot && !p.isDisconnected && io.sockets.sockets.has(p.socketId));

    // Verificar si el jugador que llega es un participante legítimo de la partida en curso
    const isReturningPlayer = room && room.players.some(p =>
      (p.playerId && p.playerId === effectivePlayerId) ||
      (p.clientId && p.clientId === effectiveClientId) ||
      p.socketId === socket.id ||
      (p.name && cleanName && p.name.toLowerCase() === cleanName.toLowerCase()) ||
      (p.name && cleanName && p.name.toLowerCase() === `${cleanName.toLowerCase()} (auto)`)
    );

    // Si la sala está en 'playing', solo se considera fantasma abandonada si:
    // 1) NO hay humanos vivos conectados, Y
    // 2) El que se conecta NO es un jugador que regresa a continuar su partida, Y
    // 3) Todos los humanos desconectados llevan más de 3 minutos desconectados
    const isAbandonedGhostRoom = room && room.status === 'playing' && !isReturningPlayer && !hasLiveHumans &&
      room.players.every(p => p.isBot || (p.disconnectedAt && (Date.now() - p.disconnectedAt > 180000)));

    // Si el usuario forzó el reinicio, o la sala no existe, o ya concluyó,
    // o si estaba en 'playing' pero quedó fantasma abandonada por más de 3 minutos:
    if (forceReset || !room || room.status === 'session_finished' || isAbandonedGhostRoom) {
      room = createInitialRoom(formattedRoomId, socket.id);
      if (gameRate !== undefined && !isNaN(parseInt(gameRate))) {
        room.gameRate = Math.max(0, parseInt(gameRate));
      }
      if (penaltyValue !== undefined && !isNaN(parseInt(penaltyValue))) {
        room.penaltyPerPass = Math.max(0, parseInt(penaltyValue));
      }
      if (maxPlayers !== undefined && !isNaN(parseInt(maxPlayers))) {
        const pMax = parseInt(maxPlayers);
        if (pMax >= 2 && pMax <= 4) {
          room.maxPlayers = pMax;
        }
      }
      rooms.set(formattedRoomId, room);
    }

    if (room.cleanupTimer) {
      clearTimeout(room.cleanupTimer);
      room.cleanupTimer = null;
    }

    // 1. Verificar si hay un jugador existente con este playerId, clientId, socketId o nombre (Reconexión legítima)
    let matchPlayer = room.players.find(p =>
      (p.playerId && effectivePlayerId && p.playerId === effectivePlayerId) ||
      (p.clientId && effectiveClientId && p.clientId === effectiveClientId) ||
      (p.socketId && socket.id && p.socketId === socket.id)
    );

    // Solo si no hubo coincidencia por IDs y el apodo es personalizado (NO el genérico 'Jugador')
    if (!matchPlayer && cleanName && cleanName.toLowerCase() !== 'jugador') {
      matchPlayer = room.players.find(p =>
        p.name && (p.name.toLowerCase() === cleanName.toLowerCase() || p.name.toLowerCase() === `${cleanName.toLowerCase()} (auto)`)
      );
    }

    if (matchPlayer) {
      // Si había un socket previo zombie diferente, desconectarlo
      if (matchPlayer.socketId && matchPlayer.socketId !== socket.id) {
        const oldSock = io.sockets.sockets.get(matchPlayer.socketId);
        if (oldSock) oldSock.disconnect(true);
      }
      matchPlayer.socketId = socket.id;
      matchPlayer.playerId = effectivePlayerId;
      matchPlayer.clientId = effectiveClientId;
      matchPlayer.name = cleanName;
      matchPlayer.avatar = avatar || matchPlayer.avatar;
      matchPlayer.isBot = false;
      matchPlayer.isDisconnected = false;
      matchPlayer.disconnectedAt = null;
      matchPlayer.lastSeen = Date.now();

      if (matchPlayer.graceTimer) {
        clearTimeout(matchPlayer.graceTimer);
        matchPlayer.graceTimer = null;
      }

      // Si era el anfitrión o el anfitrión no está vivo, este jugador es el anfitrión
      if (room.hostId === matchPlayer.socketId || !room.players.some(p => p.socketId === room.hostId && io.sockets.sockets.has(p.socketId))) {
        room.hostId = socket.id;
      }

      // Avisar a la sala que el jugador se reconectó
      io.to(room.id).emit('player_reconnected', {
        seat: matchPlayer.seat,
        playerName: matchPlayer.name
      });
    } else {
      if (room.status === 'waiting') {
        // En SALA DE ESPERA:
        // Si hay algún bot, se reemplaza por el humano
        const botSeat = room.players.find(p => p.isBot);
        if (botSeat) {
          botSeat.socketId = socket.id;
          botSeat.playerId = effectivePlayerId;
          botSeat.clientId = effectiveClientId;
          botSeat.name = cleanName;
          botSeat.avatar = avatar || 'avatar_1';
          botSeat.isBot = false;
          botSeat.isDisconnected = false;
          botSeat.disconnectedAt = null;
          botSeat.lastSeen = Date.now();
        } else if (room.players.length < (room.maxPlayers || 2)) {
          // Si hay espacio, añadir al jugador
          const takenSeats = room.players.map(p => p.seat);
          let freeSeat = 0;
          for (let s = 0; s < 4; s++) {
            if (!takenSeats.includes(s)) {
              freeSeat = s;
              break;
            }
          }
          const newPlayer = {
            socketId: socket.id,
            playerId: effectivePlayerId,
            clientId: effectiveClientId,
            id: socket.id,
            name: cleanName,
            avatar: avatar || 'avatar_1',
            seat: freeSeat,
            isBot: false,
            ready: false,
            hand: [],
            passesTotal: 0,
            passesRound: 0,
            wins: 0,
            points: 0,
            isDisconnected: false,
            disconnectedAt: null,
            lastSeen: Date.now()
          };
          room.players.push(newPlayer);
        } else {
          // La sala de espera está llena
          socket.emit('error_message', `La sala ${formattedRoomId} ya está llena (${room.players.length}/${room.maxPlayers || 2}).`);
          return;
        }
      } else {
        // En PARTIDA ACTIVA ('playing'):
        // Si no es un jugador que estaba en la partida, rechazar
        if (!takeSeat) {
          socket.emit('error_message', `La partida en la mesa ${formattedRoomId} ya está en curso con otros jugadores.`);
          return;
        }
      }
    }

    // Si estamos en espera, reasignar asientos y asegurar que el anfitrión esté vivo
    if (room.status === 'waiting') {
      const liveHost = room.players.find(p => p.socketId === room.hostId && io.sockets.sockets.has(p.socketId));
      if (!liveHost) {
        // Asignar el anfitrión al primer humano conectado en la sala
        const firstLiveHuman = room.players.find(p => !p.isBot && p.socketId && io.sockets.sockets.has(p.socketId));
        if (firstLiveHuman) {
          room.hostId = firstLiveHuman.socketId;
        } else if (room.players.length > 0 && room.players[0].socketId) {
          room.hostId = room.players[0].socketId;
        }
      }
      room.players.forEach((p, idx) => p.seat = idx);
    }

    currentRoomId = formattedRoomId;
    socket.join(formattedRoomId);

    socket.emit('joined_successfully', {
      roomId: formattedRoomId,
      playerSeat: room.players.find(p => p.socketId === socket.id)?.seat
    });

    broadcastRoom(room);
  });

  // Reclamar Anfitrión manualmente
  socket.on('claim_host', () => {
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;
    room.hostId = socket.id;
    broadcastRoom(room);
  });

  // Limpiar mesa de espera (dejar solo al llamante como anfitrión único)
  socket.on('reset_lobby', () => {
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;
    const me = room.players.find(p => p.socketId === socket.id);
    room.players = [{
      socketId: socket.id,
      clientId: me ? me.clientId : socket.id,
      id: socket.id,
      name: me ? me.name : 'Jugador',
      avatar: me ? me.avatar : 'avatar_1',
      seat: 0,
      isBot: false,
      ready: false,
      hand: [],
      passesTotal: 0,
      passesRound: 0,
      wins: 0,
      points: 0,
      lastSeen: Date.now()
    }];
    room.hostId = socket.id;
    room.status = 'waiting';
    broadcastRoom(room);
  });

  // Configurar el número de jugadores (2, 3 o 4)
  socket.on('set_player_count', ({ count }) => {
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room || room.status !== 'waiting') return;

    // Solo el anfitrión puede cambiar el número de jugadores
    const hostConnected = room.players.some(p => p.socketId === room.hostId && io.sockets.sockets.has(p.socketId));
    if (room.hostId !== socket.id) {
      if (!hostConnected) {
        room.hostId = socket.id;
      } else {
        socket.emit('error_message', 'Solo el anfitrión puede configurar la mesa.');
        return;
      }
    }

    const num = parseInt(count);
    if (![2, 3, 4].includes(num)) return;

    room.maxPlayers = num;

    // Si hay más jugadores/bots de los configurados, remover bots sobrantes
    while (room.players.length > room.maxPlayers) {
      const botIndex = room.players.findLastIndex(p => p.isBot);
      if (botIndex !== -1) {
        room.players.splice(botIndex, 1);
      } else {
        room.players.pop();
      }
    }

    // Reasignar asientos consecutivamente
    room.players.forEach((p, idx) => {
      p.seat = idx;
    });

    broadcastRoom(room);
  });

  // Agregar Bot para completar los asientos
  socket.on('add_bot', () => {
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    const maxP = room ? (room.maxPlayers || 2) : 2;
    if (!room || room.players.length >= maxP || room.status !== 'waiting') return;

    if (room.hostId && room.hostId !== socket.id) {
      socket.emit('error_message', 'Solo el anfitrión puede agregar bots.');
      return;
    }

    const botNames = ['Mateo Bot', 'Sofía Bot', 'Carlos Bot', 'Valentina Bot', 'Lucas Bot', 'Camila Bot'];
    const botAvatars = ['avatar_2', 'avatar_3', 'avatar_4', 'avatar_5', 'avatar_6', 'avatar_7', 'avatar_8', 'avatar_10', 'avatar_17', 'avatar_18', 'avatar_19'];

    const takenSeats = room.players.map(p => p.seat);
    let freeSeat = 0;
    for (let s = 0; s < maxP; s++) {
      if (!takenSeats.includes(s)) {
        freeSeat = s;
        break;
      }
    }

    const availableNames = botNames.filter(n => !room.players.some(p => p.name === n));
    const botName = availableNames[0] || `Bot ${freeSeat + 1}`;
    const botAvatar = botAvatars[freeSeat % botAvatars.length];

    room.players.push({
      socketId: `bot_${Date.now()}_${freeSeat}`,
      id: `bot_${freeSeat}`,
      name: botName,
      avatar: botAvatar,
      seat: freeSeat,
      isBot: true,
      ready: true,
      hand: [],
      passesTotal: 0,
      passesRound: 0,
      wins: 0,
      points: 0
    });

    broadcastRoom(room);
  });

  // Eliminar bot
  socket.on('remove_bot', ({ seat }) => {
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room || room.status !== 'waiting') return;

    if (room.hostId && room.hostId !== socket.id) {
      socket.emit('error_message', 'Solo el anfitrión puede remover bots.');
      return;
    }

    room.players = room.players.filter(p => !(p.seat === seat && p.isBot));
    // Reasignar asientos
    room.players.forEach((p, idx) => p.seat = idx);
    broadcastRoom(room);
  });

  // Iniciar partida
  socket.on('start_game', (data) => {
    let targetRoomId = (data && data.roomId) || currentRoomId;
    let room = targetRoomId ? rooms.get(targetRoomId) : null;
    if (!room) {
      for (const r of rooms.values()) {
        if (r.players && r.players.some(p => p.socketId === socket.id || (data && data.playerId && p.playerId === data.playerId))) {
          room = r;
          targetRoomId = r.id;
          break;
        }
      }
    }
    if (!room || room.status === 'playing') return;

    currentRoomId = room.id;
    socket.join(room.id);

    // Asegurar que el anfitrión esté sincronizado con su socket vivo
    const pId = (data && data.playerId) || socketToPlayerId.get(socket.id);
    const cId = data && data.clientId;
    let hostPlayer = room.players.find(p => p.socketId === socket.id || (pId && p.playerId === pId) || (cId && p.clientId === cId));
    if (!hostPlayer && room.hostId) {
      hostPlayer = room.players.find(p => p.socketId === room.hostId);
    }
    if (hostPlayer) {
      hostPlayer.socketId = socket.id;
      hostPlayer.isDisconnected = false;
      hostPlayer.disconnectedAt = null;
      room.hostId = socket.id;
    }

    if (room.hostId && room.hostId !== socket.id) {
      socket.emit('error_message', 'Solo el anfitrión puede iniciar la partida.');
      return;
    }

    const maxP = room.maxPlayers || 2;
    if (room.players.length !== maxP) {
      socket.emit('error_message', `Se requieren exactamente ${maxP} jugadores para iniciar.`);
      return;
    }

    startRound(room);
    // Emisión directa garantizada al anfitrión que dio clic a empezar
    socket.emit('room_update', getSafeRoomData(room, socket.id));
  });

  // Siguiente ronda
  socket.on('next_round', (data) => {
    let targetRoomId = (data && data.roomId) || currentRoomId;
    let room = targetRoomId ? rooms.get(targetRoomId) : null;
    if (!room) {
      for (const r of rooms.values()) {
        if (r.players && r.players.some(p => p.socketId === socket.id || (data && data.playerId && p.playerId === data.playerId))) {
          room = r;
          targetRoomId = r.id;
          break;
        }
      }
    }
    if (!room || room.status !== 'round_end') return;

    const pId = (data && data.playerId) || socketToPlayerId.get(socket.id);
    const cId = data && data.clientId;
    let clickPlayer = room.players.find(p => p.socketId === socket.id || (pId && p.playerId === pId) || (cId && p.clientId === cId));
    if (clickPlayer) {
      clickPlayer.socketId = socket.id;
      clickPlayer.isDisconnected = false;
      clickPlayer.disconnectedAt = null;
    }

    startRound(room);
    socket.emit('room_update', getSafeRoomData(room, socket.id));
  });

  // Sincronizar mesa a petición del cliente (para recuperarse de bloqueos o reconexiones)
  socket.on('request_room_refresh', (data) => {
    let rId = (data && data.roomId) || currentRoomId;
    let room = rId ? rooms.get(rId) : null;
    if (!room) {
      for (const r of rooms.values()) {
        if (r.players && r.players.some(p => p.socketId === socket.id || (data && data.playerId && p.playerId === data.playerId) || (data && data.clientId && p.clientId === data.clientId))) {
          room = r;
          rId = r.id;
          break;
        }
      }
    }
    if (!room) return;
    currentRoomId = room.id;
    socket.join(room.id);

    const player = room.players.find(p => p.socketId === socket.id || (data && data.playerId && p.playerId === data.playerId) || (data && data.clientId && p.clientId === data.clientId));
    if (player) {
      if (player.socketId !== socket.id) {
        player.socketId = socket.id;
      }
      player.isDisconnected = false;
      player.disconnectedAt = null;
      player.lastSeen = Date.now();
    }

    socket.emit('room_update', getSafeRoomData(room, socket.id));
    broadcastRoom(room);
  });

  // Jugar ficha
  socket.on('play_tile', ({ tileId, side, left, right, actionId, clientId, playerId }) => {
    let rId = currentRoomId;
    let room = rId ? rooms.get(rId) : null;
    if (!room) {
      for (const r of rooms.values()) {
        if (r.players && r.players.some(p => p.socketId === socket.id || (playerId && p.playerId === playerId) || (clientId && p.clientId === clientId))) {
          room = r;
          rId = r.id;
          break;
        }
      }
    }
    if (!room || room.status !== 'playing') return;

    let player = room.players.find(p => p.socketId === socket.id || (playerId && p.playerId === playerId) || (clientId && p.clientId === clientId));
    if (!player) return;
    if (player.socketId !== socket.id) player.socketId = socket.id;

    // Idempotencia: si la jugada ya fue colocada y registrada (por corte de red en el envío)
    if (actionId && room.lastActionId === actionId) {
      broadcastRoom(room);
      return;
    }

    if (player.seat !== room.currentTurnSeat) {
      const onBoard = room.board.some(t => t.id === tileId || `${t.left}-${t.right}` === tileId);
      if (onBoard) {
        broadcastRoom(room);
        return;
      }
      socket.emit('error_message', 'No es tu turno.');
      return;
    }

    const success = handlePlayTile(room, player, tileId, side, left, right, actionId);
    if (!success) {
      const isAlreadyOnBoard = room.board.some(t => t.id === tileId || `${t.left}-${t.right}` === tileId);
      if (isAlreadyOnBoard) {
        broadcastRoom(room);
        return;
      }
      socket.emit('error_message', 'Jugada no válida para ese extremo.');
    } else {
      room.lastActionId = actionId;
      storage.saveRoomsToDisk(rooms);
    }
  });

  // Pasar turno
  socket.on('pass_turn', (data) => {
    let rId = (data && data.roomId) ? String(data.roomId).toUpperCase().trim() : currentRoomId;
    let room = rId ? rooms.get(rId) : null;
    if (!room) {
      for (const r of rooms.values()) {
        if (r.players && r.players.some(p => p.socketId === socket.id || (data && data.clientId && p.clientId === data.clientId))) {
          room = r;
          rId = r.id;
          break;
        }
      }
    }
    if (!room || room.status !== 'playing') {
      if (room) socket.emit('room_update', getSafeRoomData(room, socket.id));
      return;
    }
    currentRoomId = room.id;
    socket.join(room.id);

    let player = room.players.find(p => p.socketId === socket.id);
    if (!player && data && data.clientId) {
      player = room.players.find(p => p.clientId === data.clientId);
    }
    if (!player && data && data.seat !== undefined) {
      player = room.players.find(p => p.seat === Number(data.seat));
    }

    if (!player) {
      socket.emit('error_message', 'No se encontró tu jugador en la mesa.');
      socket.emit('room_update', getSafeRoomData(room, socket.id));
      return;
    }

    if (player.socketId !== socket.id) {
      player.socketId = socket.id;
    }

    if (player.seat !== room.currentTurnSeat) {
      socket.emit('error_message', `No es tu turno. Le toca tirar al Asiento ${room.currentTurnSeat + 1}.`);
      socket.emit('room_update', getSafeRoomData(room, socket.id));
      return;
    }

    const playable = getPlayableTiles(player.hand, room.leftEnd, room.rightEnd);
    if (playable.length > 0) {
      socket.emit('error_message', 'Tienes fichas disponibles para jugar. En dominó no se puede pasar si tienes jugada.');
      socket.emit('room_update', getSafeRoomData(room, socket.id));
      return;
    }

    handlePassTurn(room, player);
  });

  // Configurar valor de penalización / aportación por paso (EXCLUSIVO DEL ANFITRIÓN)
  socket.on('set_penalty_value', ({ penaltyValue }) => {
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    // Solo el anfitrión tiene permiso de definir el costo por pase
    if (room.hostId && room.hostId !== socket.id) {
      socket.emit('error_message', 'Solo el anfitrión de la sala puede modificar el costo por pase.');
      return;
    }

    const num = Math.max(0, parseInt(penaltyValue) || 0);
    room.penaltyPerPass = num;
    broadcastRoom(room);
  });

  // Configurar valor de pago por partida (EXCLUSIVO DEL ANFITRIÓN)
  socket.on('set_game_rate', ({ gameRate }) => {
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    // Solo el anfitrión tiene permiso de definir el costo por partida
    if (room.hostId && room.hostId !== socket.id) {
      socket.emit('error_message', 'Solo el anfitrión de la sala puede modificar el costo por partida.');
      return;
    }

    const num = Math.max(0, parseInt(gameRate) || 0);
    room.gameRate = num;
    broadcastRoom(room);
  });

  // Configurar ambos valores de una vez (Partida y Pases - EXCLUSIVO DEL ANFITRIÓN)
  socket.on('set_bet_settings', ({ gameRate, penaltyValue }) => {
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    // Solo el anfitrión tiene permiso de definir las apuestas
    if (room.hostId && room.hostId !== socket.id) {
      socket.emit('error_message', 'Solo el anfitrión de la sala puede modificar las apuestas.');
      return;
    }

    if (gameRate !== undefined && !isNaN(parseInt(gameRate))) {
      room.gameRate = Math.max(0, parseInt(gameRate));
    }
    if (penaltyValue !== undefined && !isNaN(parseInt(penaltyValue))) {
      room.penaltyPerPass = Math.max(0, parseInt(penaltyValue));
    }
    broadcastRoom(room);
  });

  // Reacción con emojis o frases rápidas
  socket.on('send_reaction', ({ emoji, text }) => {
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    const player = room.players.find(p => p.socketId === socket.id);
    if (player) {
      io.to(room.id).emit('reaction_received', {
        seat: player.seat,
        name: player.name,
        emoji,
        text
      });
    }
  });

  // Reiniciar partida completa
  socket.on('reset_match', () => {
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    room.round = 0;
    room.status = 'waiting';
    room.board = [];
    room.leftEnd = null;
    room.rightEnd = null;
    room.consecutivePasses = 0;
    room.history = [];
    room.lastTilePlayedBy = null;
    room.passTransactions = [];
    room.players.forEach(p => {
      p.hand = [];
      p.passesTotal = 0;
      p.passesRound = 0;
      p.forcedPassesTotal = 0;
      p.forcedPassesRound = 0;
      p.wins = 0;
      p.losses = 0;
      p.hasLeft = false;
      p.points = 0;
      p.ready = p.isBot ? true : false;
    });

    broadcastRoom(room);
  });

  // Abandonar partida en cualquier momento (se toma como juego perdido)
  socket.on('leave_game', () => {
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    const player = room.players.find(p => p.socketId === socket.id);
    if (!player) return;

    const wasPlaying = (room.status === 'playing');
    if (wasPlaying) {
      player.losses = (player.losses || 0) + 1;
      player.hasLeft = true;

      const activePlayers = room.players.filter(p => !p.hasLeft);
      if (activePlayers.length < 2) {
        // Solo queda 1 jugador activo: gana por abandono del rival
        const soleWinner = activePlayers[0];
        if (soleWinner) {
          handleRoundEnd(room, {
            type: 'surrender',
            winnerSeat: soleWinner.seat,
            winnerName: soleWinner.name,
            surrenderedBy: player.name
          });
        }
        io.to(room.id).emit('player_surrendered', {
          playerName: player.name,
          roundEnded: true,
          winnerName: soleWinner ? soleWinner.name : ''
        });
      } else {
        // Siguen al menos 2 personas: el juego continúa para ellas
        player.hand = [];
        io.to(room.id).emit('player_surrendered', {
          playerName: player.name,
          roundEnded: false,
          remainingCount: activePlayers.length
        });

        // Si era el turno del que abandonó, pasar el turno
        if (room.currentTurnSeat === player.seat) {
          advanceTurnToNextActive(room);
        } else {
          broadcastRoom(room);
        }
      }
    } else if (room.status === 'waiting' || room.status === 'session_finished') {
      if (player && player.playerId) {
        storage.expireInvitationsFromSender(player.playerId, room.id);
      }
      room.players = room.players.filter(p => p.socketId !== socket.id && p.playerId !== player.playerId);
      room.players.forEach((p, idx) => p.seat = idx);
      const firstHuman = room.players.find(p => !p.isBot);
      if (firstHuman) {
        room.hostId = firstHuman.socketId;
      }
      broadcastRoom(room);
    } else {
      broadcastRoom(room);
    }

    socket.emit('leave_game_ack', {
      playerName: player.name,
      losses: player.losses,
      wasPlaying: wasPlaying
    });
  });

  // Solicitar corte de balance en vivo provisional (sin finalizar la sesión)
  socket.on('get_live_balance', (data) => {
    const rId = (data && data.roomId) || currentRoomId;
    if (!rId) return;
    const room = rooms.get(rId);
    if (!room) return;

    const liveSnapshot = calculateSessionBalance(room);
    socket.emit('live_balance_snapshot', liveSnapshot);
  });

  // Acabar de jugar todos los jugadores: genera el Balance Final
  socket.on('finish_session', (data) => {
    const rId = (data && data.roomId) || currentRoomId;
    if (!rId) return;
    const room = rooms.get(rId);
    if (!room) return;

    const balanceData = calculateSessionBalance(room);
    room.status = 'session_finished';
    room.finalBalance = balanceData;

    // Emitir directamente al socket solicitante
    socket.emit('session_finished', balanceData);

    // Emitir a todos los jugadores conectados de la sala
    room.players.forEach(p => {
      if (!p.isBot && p.socketId) {
        io.to(p.socketId).emit('session_finished', balanceData);
      }
    });

    // Emitir por canal de sala y actualización general
    io.to(room.id).emit('session_finished', balanceData);
    broadcastRoom(room);
  });

  // Reiniciar sesión para jugar de nuevo
  socket.on('restart_session', () => {
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    room.round = 0;
    room.status = 'waiting';
    room.board = [];
    room.leftEnd = null;
    room.rightEnd = null;
    room.consecutivePasses = 0;
    room.history = [];
    room.finalBalance = null;
    room.lastTilePlayedBy = null;
    room.passTransactions = [];
    room.players.forEach(p => {
      p.hand = [];
      p.passesTotal = 0;
      p.passesRound = 0;
      p.forcedPassesTotal = 0;
      p.forcedPassesRound = 0;
      p.wins = 0;
      p.losses = 0;
      p.hasLeft = false;
      p.points = 0;
      p.ready = p.isBot ? true : false;
    });

    io.to(room.id).emit('session_restarted');
    broadcastRoom(room);
  });

  socket.on('keep_alive', () => {
    // Mantener la conexión activa en segundo plano
  });

  socket.on('disconnect', () => {
    const pId = socketToPlayerId.get(socket.id);
    if (pId && userSockets.has(pId)) {
      userSockets.get(pId).delete(socket.id);
      if (userSockets.get(pId).size === 0) userSockets.delete(pId);
    }
    socketToPlayerId.delete(socket.id);

    // Invalidar proactivamente invitaciones si el anfitrión en sala de espera se desconecta
    rooms.forEach(r => {
      if (r.status === 'waiting') {
        const pl = r.players.find(p => p.socketId === socket.id || (pId && p.playerId === pId));
        if (pl) {
          pl.isDisconnected = true;
          pl.disconnectedAt = Date.now();
          pl.socketId = null;
          storage.expireInvitationsFromSender(pl.playerId || pId, r.id);
          broadcastRoom(r);
          storage.saveRoomsToDisk(rooms);
        }
      }
    });

    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    const player = room.players.find(p => p.socketId === socket.id);
    if (!player) return;

    player.isDisconnected = true;
    player.disconnectedAt = Date.now();
    player.socketId = null;

    if (room.status === 'waiting') {
      if (player.playerId || pId) {
        storage.expireInvitationsFromSender(player.playerId || pId, room.id);
      }
      broadcastRoom(room);
      storage.saveRoomsToDisk(rooms);
    } else if (room.status === 'playing') {
      // En partida en curso:
      // Mantener visible y funcional el tablero del jugador que sigue conectado.
      // Muéstrale «Tu compañero se está reconectando».
      // Si es su turno, permite que juegue normalmente.
      // Cuando el turno llegue al jugador desconectado, espera durante el periodo de gracia y conserva su asiento.
      // Evita saltar turnos o jugar en nombre del jugador desconectado.
      const graceSeconds = 180; // 3 minutos de gracia para que cualquier accidente o cierre permita volver al juego con un click
      const isHisTurn = (room.currentTurnSeat === player.seat);

      io.to(room.id).emit('player_disconnected', {
        seat: player.seat,
        playerName: player.name,
        graceSeconds: graceSeconds,
        isHisTurn: isHisTurn
      });

      broadcastRoom(room);
      storage.saveRoomsToDisk(rooms);

      if (player.graceTimer) clearTimeout(player.graceTimer);
      player.graceTimer = setTimeout(() => {
        player.graceTimer = null;
        if (player.isDisconnected) {
          // El tiempo de espera se agotó sin reconexión
          io.to(room.id).emit('reconnect_grace_expired', {
            seat: player.seat,
            playerName: player.name
          });
          storage.saveRoomsToDisk(rooms);
        }
      }, graceSeconds * 1000);
    }
  });
});

server.listen(PORT, () => {
  console.log(`Servidor de Dominó activo en http://localhost:${PORT}`);
  // Sincronizar amistades y suscripciones Web Push persistentes con Google Sheets si las credenciales están configuradas
  if (storage.googleSheets && storage.googleSheets.isConfigured()) {
    storage.syncFriendshipsFromGoogleSheets().then(res => {
      console.log(`[Google Sheets] Inicio de sincronización: ${res.synced} amistades nuevas cargadas (Total: ${res.total}).`);
    }).catch(err => {
      console.warn('[Google Sheets] No se pudo sincronizar amistades en el arranque:', err.message);
    });
    storage.syncPushSubscriptionsFromGoogleSheets(true).then(res => {
      console.log(`[Google Sheets] Suscripciones Web Push restauradas: ${res.synced}.`);
    }).catch(err => {
      console.warn('[Google Sheets] No se pudo sincronizar PushSubscriptions en el arranque:', err.message);
    });
  } else {
    console.log('[Google Sheets] Variables de entorno no configuradas. Operando con almacenamiento local.');
  }
});
