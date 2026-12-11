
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

function makeCode() {
  return Math.random().toString(36).substring(2, 7).toUpperCase();
}

function roomInfo(room) {
  return {
    code: room.code,
    players: Object.values(room.players),
    automaticQB: !Object.values(room.players).some(p => p.role === "qb"),
    playStarted: room.playStarted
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

io.on("connection", socket => {
  socket.on("createRoom", callback => {
    let code;
    do {
      code = makeCode();
    } while (rooms[code]);

    rooms[code] = {
      code,
      players: {},
      playStarted: false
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
      lastCallAt: 0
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

    socket.join(code);
    socket.data.room = code;

    room.players[socket.id] = {
      id: socket.id,
      role: "unselected",
      x: 450,
      y: 250,
      receiverNumber: null,
      calling: false,
      lastCallAt: 0
    };

    callback({ success: true, code });
    updateRoom(code);
  });

  socket.on("selectRole", role => {
    const code = socket.data.room;
    const room = rooms[code];
    if (!room || !room.players[socket.id]) return;
    if (room.playStarted) return;

    if (!["offense", "defense", "qb"].includes(role)) return;

    const count = Object.values(room.players)
      .filter(p => p.role === role && p.id !== socket.id).length;

    const limit = role === "qb" ? 1 : 2;

    if (count >= limit) {
      socket.emit("roleError", "That position is full.");
      return;
    }

    const number = count + 1;
    const position = startingPosition(role, number);
    const player = room.players[socket.id];

    player.role = role;
    player.x = position.x;
    player.y = position.y;
    player.receiverNumber = role === "offense" ? number : null;
    player.calling = false;
    player.lastCallAt = 0;

    updateRoom(code);
  });

  socket.on("startPlay", () => {
    const code = socket.data.room;
    const room = rooms[code];
    if (!room || room.playStarted) return;

    const player = room.players[socket.id];
    if (!player || player.role !== "qb") return;

    room.playStarted = true;
    io.to(code).emit("playStarted");
    updateRoom(code);
  });

  socket.on("playerMove", position => {
    const code = socket.data.room;
    const room = rooms[code];
    if (!room || !room.players[socket.id]) return;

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
  });

  socket.on("callForPass", () => {
    const code = socket.data.room;
    const room = rooms[code];
    if (!room || !room.playStarted) return;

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
  });

  socket.on("pass", receiver => {
    const code = socket.data.room;
    const room = rooms[code];
    if (!room || !room.playStarted) return;

    const player = room.players[socket.id];
    if (!player || player.role !== "qb") return;
    if (![1, 2].includes(receiver)) return;

    const target = Object.values(room.players)
      .find(p => p.role === "offense" && p.receiverNumber === receiver);

    if (!target) {
      socket.emit("roleError", "That receiver is not in the game.");
      return;
    }

    io.to(code).emit("passThrown", {
      receiver,
      x: target.x,
      y: target.y
    });

    setTimeout(() => {
      if (rooms[code] && rooms[code].players[target.id]) {
        io.to(code).emit("ballCaught", {
          receiver,
          playerId: target.id
        });
      }
    }, 900);
  });

  socket.on("disconnect", () => {
    const code = socket.data.room;
    const room = rooms[code];
    if (!room) return;

    delete room.players[socket.id];

    if (Object.keys(room.players).length === 0) {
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
