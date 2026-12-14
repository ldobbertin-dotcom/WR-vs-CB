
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
const INTERCEPTION_DISTANCE = 24;
const CALL_COOLDOWN = 2000;
const CALL_DISPLAY_TIME = 1500;
const BALL_SPEED = 8.5;
const BALL_UPDATE_RATE = 40;
const MAX_FLIGHT_TIME = 5000;
const MAX_LEAD_TIME = 1.5;
const MAX_PLAYER_SPEED = 350;
const STOP_SPEED = 12;
const STOP_TIMEOUT = 100;

const FIELD_START = 100;
const FIELD_END = 885;
const PIXELS_PER_YARD = (FIELD_END - FIELD_START) / 90;
const MIDFIELD = FIELD_START + PIXELS_PER_YARD * 40;
const QB_OFFSET = 55;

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

function getQB(room) {
  return Object.values(room.players).find(p => p.role === "qb") || {
    id: "AUTO_QB",
    role: "qb",
    x: Math.max(15, room.lineOfScrimmage - QB_OFFSET),
    y: 250,
    isAutomatic: true
  };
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
      x: Math.max(15, room.lineOfScrimmage - QB_OFFSET),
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
    playEnded: room.playEnded,
    down: room.down,
    yardsToGo: room.yardsToGo,
    lineOfScrimmage: room.lineOfScrimmage,
    midfieldReached: room.midfieldReached,
    driveOver: room.driveOver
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
  clearTimeout(room.nextPlayTimer);
}

function resetPositions(room) {
  const receivers = getReceivers(room);
  const defenders = Object.values(room.players).filter(p => p.role === "cb");

  for (const player of Object.values(room.players)) {
    if (player.role === "qb") {
      player.x = Math.max(15, room.lineOfScrimmage - QB_OFFSET);
      player.y = 250;
    } else if (player.role === "wr") {
      const index = receivers.findIndex(p => p.id === player.id);
      player.x = Math.max(15, room.lineOfScrimmage - 35);
      player.y = index === 0 ? 180 : 320;
    } else if (player.role === "cb") {
      const index = defenders.findIndex(p => p.id === player.id);
      player.x = Math.min(885, room.lineOfScrimmage + 40);
      player.y = index === 0 ? 180 : 320;
    }

    player.vx = 0;
    player.vy = 0;
    player.lastMoveAt = Date.now();
    player.calling = false;
  }

  room.ballPosition = null;
  room.ballInFlight = false;
  room.ballCarrier = null;
  room.hasCaughtBall = false;

  io.to(room.code).emit("clearBall");
}

function startCountdown(room) {
  if (room.countdownStarted || room.playStarted || room.driveOver) return;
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
  if (room.playStarted || room.driveOver) return;
  if (!allPlayersReady(room)) return;

  room.playEnded = false;
  room.playStarted = true;
  room.hasCaughtBall = false;
  room.ballInFlight = false;
  room.ballCarrier = null;
  room.ballPosition = null;

  io.to(room.code).emit("clearBall");
  io.to(room.code).emit("playStarted");
  updateRoom(room);
}

function calculateLeadTarget(receiver, startX, startY) {
  const speedPerSecond = BALL_SPEED * 1000 / BALL_UPDATE_RATE;

  let vx = receiver.vx || 0;
  let vy = receiver.vy || 0;

  const timeSinceMovement = Date.now() - (receiver.lastMoveAt || 0);

  if (timeSinceMovement > STOP_TIMEOUT) {
    vx = 0;
    vy = 0;
  }

  const movementSpeed = Math.hypot(vx, vy);

  if (movementSpeed < STOP_SPEED) {
    vx = 0;
    vy = 0;
  }

  let flightTime = Math.hypot(
    receiver.x - startX,
    receiver.y - startY
  ) / speedPerSecond;

  flightTime = Math.min(flightTime, MAX_FLIGHT_TIME / 1000);

  let targetX = receiver.x;
  let targetY = receiver.y;

  for (let i = 0; i < 3; i++) {
    const leadTime = Math.min(flightTime, MAX_LEAD_TIME);

    targetX = receiver.x + vx * leadTime;
    targetY = receiver.y + vy * leadTime;

    targetX = Math.max(15, Math.min(885, targetX));
    targetY = Math.max(20, Math.min(480, targetY));

    const distance = Math.hypot(
      targetX - startX,
      targetY - startY
    );

    flightTime = distance / speedPerSecond;
  }

  return { x: targetX, y: targetY };
}

// Check whether a CB is close enough to intercept the flying ball.
function checkForInterception(room, ballX, ballY) {
  const defenders = Object.values(room.players).filter(p => p.role === "cb");

  for (const defender of defenders) {
    const distance = Math.hypot(
      defender.x - ballX,
      defender.y - ballY
    );

    if (distance <= INTERCEPTION_DISTANCE) {
      return defender;
    }
  }

  return null;
}

function finishDown(room, reason) {
  if (reason === "touchdown") {
    room.driveOver = true;
    io.to(room.code).emit("touchdown");
    updateRoom(room);
    return;
  }

  if (reason === "interception") {
    room.driveOver = true;
    io.to(room.code).emit("defenseWins", {
      message: "INTERCEPTED! DEFENSE WINS!"
    });
    updateRoom(room);
    return;
  }

  const oldLine = room.lineOfScrimmage;
  let newSpot = oldLine;

  if (reason === "tackled" && room.ballCarrier) {
    const carrier = getPlayer(room, room.ballCarrier);

    if (carrier) {
      newSpot = Math.max(oldLine, carrier.x);

      if (carrier.x >= FIELD_END) {
        room.driveOver = true;
        io.to(room.code).emit("touchdown");
        updateRoom(room);
        return;
      }
    }
  }

  newSpot = Math.min(FIELD_END, newSpot);

  if (!room.midfieldReached && newSpot >= MIDFIELD) {
    room.midfieldReached = true;
    room.down = 1;
    room.lineOfScrimmage = newSpot;
    room.yardsToGo = Math.max(
      1,
      Math.ceil((FIELD_END - newSpot) / PIXELS_PER_YARD)
    );
  } else {
    room.lineOfScrimmage = newSpot;
    room.down++;

    room.yardsToGo = Math.max(
      1,
      Math.ceil(
        ((room.midfieldReached ? FIELD_END : MIDFIELD) - newSpot) /
        PIXELS_PER_YARD
      )
    );

    if (room.down > 4) {
      room.driveOver = true;
      io.to(room.code).emit("defenseWins", {
        message: "DEFENSE WINS!"
      });
      updateRoom(room);
      return;
    }
  }

  io.to(room.code).emit("downUpdate", {
    down: room.down,
    yardsToGo: room.yardsToGo,
    lineOfScrimmage: room.lineOfScrimmage,
    midfieldReached: room.midfieldReached
  });

  updateRoom(room);

  room.nextPlayTimer = setTimeout(() => {
    if (room.driveOver || Object.keys(room.players).length < 2) return;

    room.playEnded = false;
    resetPositions(room);
    updateRoom(room);
    startCountdown(room);
  }, 2500);
}

function endPlay(room, reason) {
  if (room.playEnded) return;

  room.playEnded = true;
  room.playStarted = false;

  clearTimeout(room.ballTimer);

  io.to(room.code).emit("playEnded", { reason });

  if (
    reason === "incomplete" ||
    reason === "tackled" ||
    reason === "touchdown" ||
    reason === "interception"
  ) {
    finishDown(room, reason);
  }

  updateRoom(room);
}

function throwPass(room, receiverId) {
  if (!room.playStarted || room.playEnded || room.ballInFlight) return;

  const receiver = getPlayer(room, receiverId);
  if (!receiver || receiver.role !== "wr") return;

  const qb = getQB(room);

  let ballX = qb.x;
  let ballY = qb.y;

  room.ballInFlight = true;
  room.ballPosition = { x: ballX, y: ballY };

  const target = calculateLeadTarget(receiver, ballX, ballY);
  const startedAt = Date.now();

  io.to(room.code).emit("passThrown", {
    receiverId,
    startX: ballX,
    startY: ballY,
    targetX: target.x,
    targetY: target.y,
    flightTime: MAX_FLIGHT_TIME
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

    // Check for an interception before the receiver can catch the ball.
    const interceptor = checkForInterception(room, ballX, ballY);

    if (interceptor) {
      room.ballInFlight = false;
      room.ballPosition = { x: ballX, y: ballY };

      io.to(room.code).emit("ballPosition", {
        x: ballX,
        y: ballY
      });

      io.to(room.code).emit("ballIntercepted", {
        defenderId: interceptor.id
      });

      endPlay(room, "interception");
      return;
    }

    const dx = target.x - ballX;
    const dy = target.y - ballY;
    const distance = Math.hypot(dx, dy);

    if (distance <= BALL_SPEED) {
      ballX = target.x;
      ballY = target.y;
      room.ballInFlight = false;
      room.ballPosition = { x: ballX, y: ballY };

      io.to(room.code).emit("ballPosition", {
        x: ballX,
        y: ballY
      });

      // Check one final time at the ball's landing spot.
      const finalInterceptor = checkForInterception(room, ballX, ballY);

      if (finalInterceptor) {
        io.to(room.code).emit("ballIntercepted", {
          defenderId: finalInterceptor.id
        });

        endPlay(room, "interception");
        return;
      }

      const receiverDistance = Math.hypot(
        currentReceiver.x - ballX,
        currentReceiver.y - ballY
      );

      if (receiverDistance <= CATCH_DISTANCE) {
        room.hasCaughtBall = true;
        room.ballCarrier = receiverId;
        io.to(room.code).emit("ballCaught", { receiverId });
      } else {
        endPlay(room, "incomplete");
      }

      return;
    }

    if (Date.now() - startedAt >= MAX_FLIGHT_TIME) {
      room.ballInFlight = false;
      endPlay(room, "incomplete");
      return;
    }

    ballX += (dx / distance) * BALL_SPEED;
    ballY += (dy / distance) * BALL_SPEED;

    room.ballPosition = { x: ballX, y: ballY };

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

  if (carrier.x >= FIELD_END) {
    endPlay(room, "touchdown");
    return;
  }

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
      ballCarrier: null,
      ballPosition: null,
      down: 1,
      yardsToGo: 40,
      lineOfScrimmage: FIELD_START,
      midfieldReached: false,
      driveOver: false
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

    if (room.playStarted || room.countdownStarted || room.driveOver) {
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
    if (!room || room.playStarted || room.countdownStarted || room.driveOver) return;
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
      qb: { x: Math.max(15, room.lineOfScrimmage - QB_OFFSET), y: 250 },
      wr: { x: Math.max(15, room.lineOfScrimmage - 35), y: roleCount === 0 ? 180 : 320 },
      cb: { x: Math.min(885, room.lineOfScrimmage + 40), y: roleCount === 0 ? 180 : 320 }
    };

    room.players[socket.id] = {
      id: socket.id,
      role,
      x: positions[role].x,
      y: positions[role].y,
      vx: 0,
      vy: 0,
      lastMoveAt: Date.now(),
      ready: false,
      calling: false,
      lastCall: 0,
      joinOrder
    };

    updateRoom(room);
  });

  socket.on("setReady", ready => {
    const room = getRoom(socket.data.roomCode);
    if (!room || room.playStarted || room.countdownStarted || room.driveOver) return;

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

    const now = Date.now();
    const elapsed = Math.max(0.016, (now - player.lastMoveAt) / 1000);

    let newVx = (x - player.x) / elapsed;
    let newVy = (y - player.y) / elapsed;

    const playerVelocity = Math.hypot(newVx, newVy);

    if (playerVelocity > MAX_PLAYER_SPEED) {
      newVx = (newVx / playerVelocity) * MAX_PLAYER_SPEED;
      newVy = (newVy / playerVelocity) * MAX_PLAYER_SPEED;
    }

    player.vx = player.vx * 0.35 + newVx * 0.65;
    player.vy = player.vy * 0.35 + newVy * 0.65;

    if (Math.hypot(player.vx, player.vy) < STOP_SPEED) {
      player.vx = 0;
      player.vy = 0;
    }

    player.x = x;
    player.y = y;
    player.lastMoveAt = now;

    io.to(room.code).emit("playerMoved", {
      id: player.id,
      x: player.x,
      y: player.y
    });

    checkForTackle(room);
  });

  socket.on("callForPass", () => {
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

  socket.on("restartDrive", () => {
    const room = getRoom(socket.data.roomCode);
    if (!room || !room.driveOver) return;

    clearRoomTimers(room);

    room.playStarted = false;
    room.playEnded = false;
    room.countdownStarted = false;
    room.hasCaughtBall = false;
    room.ballInFlight = false;
    room.ballCarrier = null;
    room.ballPosition = null;

    room.down = 1;
    room.yardsToGo = 40;
    room.lineOfScrimmage = FIELD_START;
    room.midfieldReached = false;
    room.driveOver = false;

    for (const player of Object.values(room.players)) {
      player.ready = Boolean(player.role);
    }

    resetPositions(room);
    updateRoom(room);
    startCountdown(room);
  });

  socket.on("backToLobby", () => {
    const room = getRoom(socket.data.roomCode);
    if (!room) return;

    clearRoomTimers(room);

    room.playStarted = false;
    room.playEnded = false;
    room.countdownStarted = false;
    room.hasCaughtBall = false;
    room.ballInFlight = false;
    room.ballCarrier = null;
    room.ballPosition = null;
    room.down = 1;
    room.yardsToGo = 40;
    room.lineOfScrimmage = FIELD_START;
    room.midfieldReached = false;
    room.driveOver = false;

    io.to(room.code).emit("clearBall");

    for (const player of Object.values(room.players)) {
      player.role = null;
      player.ready = false;
      player.x = 65;
      player.y = 250;
      player.vx = 0;
      player.vy = 0;
    }

    io.to(room.code).emit("playerLeft");
    updateRoom(room);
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
      room.ballPosition = null;
      room.driveOver = false;

      io.to(room.code).emit("clearBall");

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
