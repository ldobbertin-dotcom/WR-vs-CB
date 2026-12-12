
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static("public"));

const rooms = {};
const LINE_OF_SCRIMMAGE = 100;
const CALL_COOLDOWN = 2000;
const CALL_DISPLAY_TIME = 1500;
const TACKLE_DISTANCE = 34;
const CATCH_DISTANCE = 30;
const MAX_PLAYERS = 2;

function makeCode() {
  return Math.random().toString(36).substring(2, 7).toUpperCase();
}

function hasHumanQB(room) {
  return Object.values(room.players).some(p => p.role === "qb");
}

function roomInfo(room) {
  const players = Object.values(room.players).map(p => ({
    ...p,
    ready: !!p.ready
  }));

  if (!hasHumanQB(room)) {
    players.push({
      id: "AUTO_QB_" + room.code,
      role: "qb",
      x: 45,
      y: 250,
      receiverNumber: null,
      calling: false,
      ready: true,
      isAutomatic: true
    });
  }

  return {
    code: room.code,
    players,
    playerCount: Object.keys(room.players).length,
    readyCount: Object.values(room.players).filter(p => p.ready).length,
    automaticQB: !hasHumanQB(room),
    playStarted: room.playStarted,
    playEnded: room.playEnded,
    endReason: room.endReason
  };
}

function updateRoom(code) {
  const room = rooms[code];
  if (room) io.to(code).emit("roomUpdate", roomInfo(room));
}

function startingPosition(role, number) {
  if (role === "qb") return { x: 45, y: 250 };

  if (role === "offense") {
    return { x: 82, y: number === 1 ? 150 : 350 };
  }

  if (role === "defense") {
    return { x: 140, y: number === 1 ? 150 : 350 };
  }

  return { x: 450, y: 250 };
}

function bothPlayersReady(room) {
  const players = Object.values(room.players);

  return (
    players.length === MAX_PLAYERS &&
    players.every(p => p.role !== "unselected" && p.ready)
  );
}

function scheduleAutomaticPass(code, receiverNumber = null, minDelay = 2200, maxDelay = 5500) {
  const room = rooms[code];

  if (!room || hasHumanQB(room) || room.ballThrown || room.playEnded) return;

  if (room.autoPassTimer) {
    clearTimeout(room.autoPassTimer);
  }

  const delay = Math.floor(
    minDelay + Math.random() * (maxDelay - minDelay + 1)
  );

  room.autoPassTimer = setTimeout(() => {
    const currentRoom = rooms[code];

    if (
      !currentRoom ||
      hasHumanQB(currentRoom) ||
      currentRoom.ballThrown ||
      currentRoom.playEnded
    ) return;

    currentRoom.autoPassTimer = null;

    const available = Object.values(currentRoom.players)
      .filter(p => p.role === "offense");

    if (available.length === 0) {
      scheduleAutomaticPass(code);
      return;
    }

    let chosen;

    if (receiverNumber !== null) {
      chosen = available.find(
        p => p.receiverNumber === receiverNumber
      );
    }

    if (!chosen) {
      const callingPlayers = available.filter(p => p.calling);
      const choices = callingPlayers.length > 0 ? callingPlayers : available;

      chosen = choices[Math.floor(Math.random() * choices.length)];
    }

    throwPass(code, chosen.receiverNumber);
  }, delay);
}

function startCountdown(code) {
  const room = rooms[code];

  if (!room || room.playStarted || room.countdownRunning) return;
  if (!bothPlayersReady(room)) return;

  room.countdownRunning = true;

  let count = 3;

  function countdownStep() {
    const currentRoom = rooms[code];

    if (!currentRoom || currentRoom.playStarted) return;

    io.to(code).emit("countdownTick", count);

    if (count === 1) {
      currentRoom.countdownTimer = setTimeout(() => {
        const latestRoom = rooms[code];

        if (!latestRoom || latestRoom.playStarted) return;
        if (!bothPlayersReady(latestRoom)) {
          latestRoom.countdownRunning = false;
          return;
        }

        latestRoom.countdownRunning = false;
        latestRoom.playStarted = true;

        io.to(code).emit("playStarted");
        updateRoom(code);

        if (!hasHumanQB(latestRoom)) {
          scheduleAutomaticPass(code);
        }
      }, 1000);

      return;
    }

    count--;

    currentRoom.countdownTimer = setTimeout(countdownStep, 1000);
  }

  countdownStep();
}

function endPlay(code, reason, extraData = {}) {
  const room = rooms[code];
  if (!room || room.playEnded) return;

  room.playEnded = true;
  room.endReason = reason;

  if (room.autoPassTimer) {
    clearTimeout(room.autoPassTimer);
    room.autoPassTimer = null;
  }

  if (room.ballFlightTimer) {
    clearInterval(room.ballFlightTimer);
    room.ballFlightTimer = null;
  }

  updateRoom(code);

  io.to(code).emit("playEnded", {
    reason,
    ...extraData
  });
}

function throwPass(code, receiver) {
  const room = rooms[code];
  if (!room || !room.playStarted || room.ballThrown || room.playEnded) return;

  const target = Object.values(room.players)
    .find(p => p.role === "offense" && p.receiverNumber === receiver);

  if (!target) return;

  room.ballThrown = true;

  if (room.autoPassTimer) {
    clearTimeout(room.autoPassTimer);
    room.autoPassTimer = null;
  }

  const startX = 45;
  const startY = 250;
  const initialTargetX = target.x;
  const initialTargetY = target.y;
  const flightDuration = 1600;
  const startTime = Date.now();

  io.to(code).emit("passThrown", {
    receiver,
    x: initialTargetX,
    y: initialTargetY
  });

  room.ballFlightTimer = setInterval(() => {
    const currentRoom = rooms[code];

    if (!currentRoom || currentRoom.playEnded) {
      if (currentRoom) currentRoom.ballFlightTimer = null;
      clearInterval(room.ballFlightTimer);
      return;
    }

    const currentTarget = currentRoom.players[target.id];

    if (!currentTarget) {
      endPlay(code, "incomplete");
      return;
    }

    const progress = Math.min(
      (Date.now() - startTime) / flightDuration,
      1
    );

    const aimedX = initialTargetX +
      (currentTarget.x - initialTargetX) * 0.65;

    const aimedY = initialTargetY +
      (currentTarget.y - initialTargetY) * 0.65;

    const ballX = startX + (aimedX - startX) * progress;
    const ballY = startY + (aimedY - startY) * progress
      - Math.sin(progress * Math.PI) * 45;

    io.to(code).emit("ballPosition", {
      x: ballX,
      y: ballY
    });

    if (progress >= 1) {
      clearInterval(currentRoom.ballFlightTimer);
      currentRoom.ballFlightTimer = null;

      const dx = ballX - currentTarget.x;
      const dy = ballY - currentTarget.y;
      const distance = Math.sqrt(dx * dx + dy * dy);

      if (distance <= CATCH_DISTANCE) {
        currentRoom.caughtPlayerId = target.id;

        io.to(code).emit("ballCaught", {
          receiver,
          playerId: target.id
        });
      } else {
        endPlay(code, "incomplete");
      }
    }
  }, 50);
}

function checkForTackle(code, defender) {
  const room = rooms[code];
  if (!room || !room.caughtPlayerId || room.playEnded) return;

  const receiver = room.players[room.caughtPlayerId];

  if (!receiver || defender.role !== "defense") return;

  const dx = defender.x - receiver.x;
  const dy = defender.y - receiver.y;
  const distance = Math.sqrt(dx * dx + dy * dy);

  if (distance <= TACKLE_DISTANCE) {
    endPlay(code, "tackled", {
      tacklerId: defender.id,
      receiverId: receiver.id
    });
  }
}

io.on("connection", socket => {
  socket.on("createRoom", callback => {
    let code;

    do {
      code = makeCode();
    } while (rooms[code]);

    rooms[code] = {
      code,
      players: {},
      playStarted: false,
      playEnded: false,
      endReason: null,
      caughtPlayerId: null,
      countdownRunning: false,
      ballThrown: false,
      countdownTimer: null,
      autoPassTimer: null,
      ballFlightTimer: null
    };

    socket.join(code);
    socket.data.room = code;

    rooms[code].players[socket.id] = {
      id: socket.id,
      role: "unselected",
      x: 450,
      y: 250,
      receiverNumber: null,
      calling: false,
      lastCallAt: 0,
      ready: false
    };

    callback({ success: true, code });
    updateRoom(code);
  });

  socket.on("joinRoom", (code, callback) => {
    code = String(code || "").toUpperCase().trim();
    const room = rooms[code];

    if (!room) {
      return callback({ success: false, message: "Room not found." });
    }

    if (Object.keys(room.players).length >= MAX_PLAYERS) {
      return callback({ success: false, message: "Room is full." });
    }

    if (room.playStarted) {
      return callback({ success: false, message: "Game already started." });
    }

    socket.join(code);
    socket.data.room = code;

    room.players[socket.id] = {
      id: socket.id,
      role: "unselected",
      x: 450,
      y: 250,
      receiverNumber: null,
      calling: false,
      lastCallAt: 0,
      ready: false
    };

    callback({ success: true, code });
    updateRoom(code);
  });

  socket.on("selectRole", role => {
    const code = socket.data.room;
    const room = rooms[code];

    if (!room || !room.players[socket.id]) return;
    if (room.playStarted || room.countdownRunning) return;
    if (!["offense", "defense", "qb"].includes(role)) return;

    const count = Object.values(room.players)
      .filter(p => p.role === role && p.id !== socket.id).length;

    const limit = role === "qb" ? 1 : 2;

    if (count >= limit) {
      socket.emit("roleError", "That position is full.");
      return;
    }

    const player = room.players[socket.id];
    const number = count + 1;
    const position = startingPosition(role, number);

    player.role = role;
    player.x = position.x;
    player.y = position.y;
    player.receiverNumber = role === "offense" ? number : null;
    player.calling = false;
    player.lastCallAt = 0;
    player.ready = false;

    updateRoom(code);
  });

  socket.on("setReady", ready => {
    const code = socket.data.room;
    const room = rooms[code];

    if (!room || !room.players[socket.id]) return;
    if (room.playStarted || room.countdownRunning) return;

    const player = room.players[socket.id];

    if (player.role === "unselected") {
      socket.emit("roleError", "Choose a position before getting ready.");
      return;
    }

    player.ready = !!ready;
    updateRoom(code);

    if (bothPlayersReady(room)) {
      startCountdown(code);
    }
  });

  socket.on("playerMove", position => {
    const code = socket.data.room;
    const room = rooms[code];

    if (!room || !room.players[socket.id] || room.playEnded) return;

    const player = room.players[socket.id];

    if (player.role !== "offense" && player.role !== "defense") return;
    if (!Number.isFinite(position.x) || !Number.isFinite(position.y)) return;

    let x = Math.max(18, Math.min(882, position.x));
    const y = Math.max(18, Math.min(482, position.y));

    if (!room.playStarted) {
      if (player.role === "offense") {
        x = Math.min(x, LINE_OF_SCRIMMAGE - 18);
      } else {
        x = Math.max(x, LINE_OF_SCRIMMAGE + 18);
      }
    }

    player.x = x;
    player.y = y;

    socket.to(code).emit("playerMoved", {
      id: socket.id,
      role: player.role,
      x: player.x,
      y: player.y
    });

    if (room.caughtPlayerId && player.role === "defense") {
      checkForTackle(code, player);
    }
  });

  socket.on("callForPass", () => {
    const code = socket.data.room;
    const room = rooms[code];

    if (!room || !room.playStarted || room.ballThrown || room.playEnded) return;

    const player = room.players[socket.id];
    if (!player || player.role !== "offense") return;

    const now = Date.now();

    if (now - player.lastCallAt < CALL_COOLDOWN) {
      socket.emit("callCooldown");
      return;
    }

    player.lastCallAt = now;
    player.calling = true;

    io.to(code).emit("receiverCalling", {
      playerId: player.id,
      receiverNumber: player.receiverNumber,
      calling: true
    });

    setTimeout(() => {
      const currentRoom = rooms[code];
      const currentPlayer = currentRoom?.players[socket.id];

      if (currentPlayer) {
        currentPlayer.calling = false;

        io.to(code).emit("receiverCalling", {
          playerId: currentPlayer.id,
          receiverNumber: currentPlayer.receiverNumber,
          calling: false
        });
      }
    }, CALL_DISPLAY_TIME);

    if (!hasHumanQB(room) && !room.ballThrown) {
      scheduleAutomaticPass(
        code,
        player.receiverNumber,
        500,
        1600
      );
    }
  });

  socket.on("pass", receiver => {
    const code = socket.data.room;
    const room = rooms[code];

    if (!room || !room.playStarted || room.ballThrown || room.playEnded) return;

    const player = room.players[socket.id];

    if (!player || player.role !== "qb") return;
    if (![1, 2].includes(receiver)) return;

    throwPass(code, receiver);
  });

  socket.on("disconnect", () => {
    const code = socket.data.room;
    const room = rooms[code];

    if (!room) return;

    delete room.players[socket.id];

    if (Object.keys(room.players).length === 0) {
      if (room.countdownTimer) clearTimeout(room.countdownTimer);
      if (room.autoPassTimer) clearTimeout(room.autoPassTimer);
      if (room.ballFlightTimer) clearInterval(room.ballFlightTimer);
      delete rooms[code];
    } else {
      updateRoom(code);
    }
  });
});

app.get("/health", (req, res) => {
  res.send("WR vs CB server is running!");
});

const PORT = process.env.PORT || 3000;

server.listen(PORT, () => {
  console.log(`WR vs CB running on port ${PORT}`);
});
