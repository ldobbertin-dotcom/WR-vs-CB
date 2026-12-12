
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static("public"));

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 5;
const TACKLE_DISTANCE = 34;
const CATCH_DISTANCE = 30;
const CALL_COOLDOWN = 2000;
const CALL_DISPLAY_TIME = 1500;
const BALL_SPEED = 8.5;
const BALL_UPDATE_RATE = 40;
const BALL_MAX_TIME = 1600;

const rooms = {};

function makeRoomCode() {
  return Math.random().toString(36).substring(2, 6).toUpperCase();
}

function getRoom(code) {
  return rooms[String(code || "").toUpperCase()];
}

function getPlayer(room, id) {
  return room.players[id];
}

function getReceivers(room) {
  return Object.values(room.players)
    .filter(p => p.role === "wr")
    .sort((a, b) => a.joinOrder - b.joinOrder);
}

function roomInfo(room) {
  const players = Object.values(room.players).map(p => ({ ...p }));

  if (!players.some(p => p.role === "qb")) {
    players.push({
      id: "AUTO_QB",
      role: "qb",
      x: 45,
      y: 250,
      ready: true,
      isAutomatic: true
    });
  }

  return {
    code: room.code,
    players,
    playerCount: Object.keys(room.players).length,
    readyCount: Object.values(room.players).filter(p => p.ready).length,
    automaticQB: !Object.values(room.players).some(p => p.role === "qb"),
    playStarted: room.playStarted,
    playEnded: room.playEnded
  };
}

function updateRoom(room) {
  io.to(room.code).emit("roomUpdate", roomInfo(room));
}

function allPlayersReady(room) {
  const players = Object.values(room.players);

  return (
    players.length >= 2 &&
    players.length <= MAX_PLAYERS &&
    players.every(p => p.role && p.ready) &&
    players.some(p => p.role === "wr")
  );
}

function clearRoomTimers(room) {
  clearInterval(room.countdownTimer);
  clearTimeout(room.ballTimer);
}

function endPlay(room, reason) {
  if (room.playEnded) return;

  room.playEnded = true;
  room.playStarted = false;

  clearRoomTimers(room);

  io.to(room.code).emit("playEnded", { reason });
  updateRoom(room);
}

function startCountdown(room) {
  if (room.countdownStarted || room.playStarted || room.playEnded) return;
  if (!allPlayersReady(room)) return;

  room.countdownStarted = true;

  let count = 3;
  io.to(room.code).emit("countdownTick", count);

  room.countdownTimer = setInterval(() => {
    count--;

    if (count > 0) {
      io.to(room.code).emit("countdownTick", count);
    } else {
      clearInterval(room.countdownTimer);
      room.countdownStarted = false;
      startPlay(room);
    }
  }, 1000);
}

function startPlay(room) {
  if (room.playStarted || room.playEnded) return;
  if (!allPlayersReady(room)) return;

  room.playStarted = true;
  io.to(room.code).emit("playStarted");
  updateRoom(room);
}

function throwPass(room, receiverId) {
  if (!room.playStarted || room.playEnded || room.ballInFlight) return;

  const receiver = getPlayer(room, receiverId);
  if (!receiver || receiver.role !== "wr") return;

  room.ballInFlight = true;

  let ballX = 75;
  let ballY = 250;

  const startedAt = Date.now();

  io.to(room.code).emit("passThrown", {
    receiverId,
    startX: ballX,
    startY: ballY,
    targetX: receiver.x,
    targetY: receiver.y,
    flightTime: BALL_MAX_TIME
  });

  function updateBall() {
    if (!room.playStarted || room.playEnded) {
      room.ballInFlight = false;
      return;
    }

    const currentReceiver = getPlayer(room, receiverId);

    if (!currentReceiver) {
      room.ballInFlight = false;
      endPlay(room, "incomplete");
      return;
    }

    const dx = currentReceiver.x - ballX;
    const dy = currentReceiver.y - ballY;
    const distance = Math.hypot(dx, dy);

    if (distance <= CATCH_DISTANCE) {
      room.ballInFlight = false;
      room.hasCaughtBall = true;
      room.ballCarrier = receiverId;

      io.to(room.code).emit("ballPosition", {
        x: currentReceiver.x,
        y: currentReceiver.y
      });

      io.to(room.code).emit("ballCaught", { receiverId });
      return;
    }

    if (Date.now() - startedAt >= BALL_MAX_TIME) {
      room.ballInFlight = false;
      endPlay(room, "incomplete");
      return;
    }

    const movement = Math.min(BALL_SPEED, distance);

    ballX += (dx / distance) * movement;
    ballY += (dy / distance) * movement;

    io.to(room.code).emit("ballPosition", {
      x: ballX,
      y: ballY
    });

    room.ballTimer = setTimeout(updateBall, BALL_UPDATE_RATE);
  }

  updateBall();
}

function checkForTackle(room) {
  if (!room.hasCaughtBall || room.playEnded) return;

  const carrier = getPlayer(room, room.ballCarrier);
  if (!carrier) return;

  const defenders = Object.values(room.players).filter(p => p.role === "cb");

  for (const defender of defenders) {
    const distance = Math.hypot(
      carrier.x - defender.x,
      carrier.y - defender.y
    );

    if (distance <= TACKLE_DISTANCE) {
      endPlay(room, "tackled");
      return;
    }
  }
}

io.on("connection", socket => {
  socket.on("createRoom", callback => {
    let code = makeRoomCode();
    while (rooms[code]) code = makeRoomCode();

    rooms[code] = {
      code,
      players: {},
      nextJoinOrder: 0,
      playStarted: false,
      playEnded: false,
      countdownStarted: false,
      hasCaughtBall: false,
      ballInFlight: false,
      ballCarrier: null
    };

    socket.join(code);
    socket.data.roomCode = code;

    if (typeof callback === "function") callback({ success: true, code });

    socket.emit("roomCreated", { code });
    updateRoom(rooms[code]);
  });

  socket.on("joinRoom", (code, callback) => {
    const room = getRoom(code);

    if (!room) {
      if (typeof callback === "function") callback({ success: false, message: "Room not found." });
      socket.emit("joinError", "Room not found.");
      return;
    }

    if (room.playStarted || room.countdownStarted) {
      if (typeof callback === "function") callback({ success: false, message: "The game has already started." });
      socket.emit("joinError", "The game has already started.");
      return;
    }

    if (Object.keys(room.players).length >= MAX_PLAYERS) {
      if (typeof callback === "function") callback({ success: false, message: "Room is full." });
      socket.emit("joinError", "Room is full.");
      return;
    }

    socket.join(room.code);
    socket.data.roomCode = room.code;

    if (typeof callback === "function") callback({ success: true, code: room.code });

    socket.emit("roomJoined", { code: room.code });
    updateRoom(room);
  });

  socket.on("selectRole", role => {
    const room = getRoom(socket.data.roomCode);
    if (!room || room.playStarted || room.countdownStarted) return;
    if (!["qb", "wr", "cb"].includes(role)) return;

    const player = getPlayer(room, socket.id);
    if (!player && Object.keys(room.players).length >= MAX_PLAYERS) return;

    const roleCount = Object.values(room.players).filter(p => p.role === role).length;
    const roleLimit = role === "qb" ? 1 : 2;

    if (roleCount >= roleLimit && (!player || player.role !== role)) {
      socket.emit("roleError", "That position is full.");
      return;
    }

    const joinOrder = player ? player.joinOrder : room.nextJoinOrder++;

    const positions = {
      qb: { x: 45, y: 250 },
      wr: { x: 65, y: roleCount === 0 ? 180 : 320 },
      cb: { x: 140, y: roleCount === 0 ? 180 : 320 }
    };

    room.players[socket.id] = {
      id: socket.id,
      role,
      x: positions[role].x,
      y: positions[role].y,
      ready: false,
      calling: false,
      lastCall: 0,
      joinOrder
    };

    updateRoom(room);
  });

  socket.on("setReady", ready => {
    const room = getRoom(socket.data.roomCode);
    if (!room || room.playStarted || room.countdownStarted) return;

    const player = getPlayer(room, socket.id);
    if (!player || !player.role) return;

    player.ready = Boolean(ready);
    updateRoom(room);

    if (allPlayersReady(room)) startCountdown(room);
  });

  socket.on("playerMove", data => {
    const room = getRoom(socket.data.roomCode);
    if (!room || !data || !room.playStarted || room.playEnded) return;

    const player = getPlayer(room, socket.id);
    if (!player) return;

    let x = Number(data.x);
    let y = Number(data.y);

    if (!Number.isFinite(x) || !Number.isFinite(y)) return;

    x = Math.max(15, Math.min(885, x));
    y = Math.max(20, Math.min(480, y));

    player.x = x;
    player.y = y;

    io.to(room.code).emit("playerMoved", {
      id: player.id,
      x: player.x,
      y: player.y
    });

    checkForTackle(room);
  });

  socket.on("callForPass", receiverNumber => {
    const room = getRoom(socket.data.roomCode);
    if (!room || !room.playStarted || room.playEnded) return;

    const player = getPlayer(room, socket.id);
    if (!player || player.role !== "wr") return;

    const now = Date.now();
    if (now - player.lastCall < CALL_COOLDOWN) return;

    player.lastCall = now;
    player.calling = true;

    io.to(room.code).emit("receiverCalling", {
      receiverId: player.id,
      calling: true
    });

    setTimeout(() => {
      player.calling = false;
      io.to(room.code).emit("receiverCalling", {
        receiverId: player.id,
        calling: false
      });
    }, CALL_DISPLAY_TIME);

    const hasHumanQB = Object.values(room.players).some(p => p.role === "qb");

    if (!hasHumanQB) {
      throwPass(room, player.id);
    }
  });

  socket.on("passTo", receiverNumber => {
    const room = getRoom(socket.data.roomCode);
    if (!room || !room.playStarted || room.playEnded) return;

    const player = getPlayer(room, socket.id);
    if (!player || player.role !== "qb") return;

    const receivers = getReceivers(room);
    const index = Number(receiverNumber) - 1;
    const receiver = receivers[index];

    if (receiver) throwPass(room, receiver.id);
  });

  socket.on("disconnect", () => {
    const room = getRoom(socket.data.roomCode);
    if (!room) return;

    delete room.players[socket.id];
    clearRoomTimers(room);

    if (Object.keys(room.players).length === 0) {
      delete rooms[room.code];
    } else {
      room.playStarted = false;
      room.playEnded = false;
      room.countdownStarted = false;
      room.hasCaughtBall = false;
      room.ballInFlight = false;
      room.ballCarrier = null;

      for (const player of Object.values(room.players)) {
        player.ready = false;
      }

      io.to(room.code).emit("playerLeft");
      updateRoom(room);
    }
  });
});

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
