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
const INTERCEPTION_DISTANCE = 25;

const BALL_SPEED = 8.5;
const BULLET_SPEED = 17;
const BALL_UPDATE_RATE = 40;
const MAX_FLIGHT_TIME = 5000;

const FIELD_START = 100;
const FIELD_END = 885;
const TOUCHDOWN_LINE = FIELD_END;
const PLAYER_MAX_X = 885;
const CARRIER_MAX_X = FIELD_END + 35;

const PIXELS_PER_YARD = (FIELD_END - FIELD_START) / 90;
const MIDFIELD = FIELD_START + PIXELS_PER_YARD * 40;
const QB_OFFSET = 55;
const QB_LINE_GAP = 14;

const AI_WR_SPEED = 6.2;
const AI_WR_CARRY_SPEED = 6.2;

const AI_CB_COVER_SPEED = 6.2;
const AI_CB_CHASE_SPEED = 6.5;

const AI_CB_VS_AI_WR_SPEED = 4.8;
const AI_CB_VS_AI_WR_CHASE_SPEED = 5.0;

// ROUTES
// Each point is an offset from the receiver's starting position.
// Positive Y moves down; negative Y moves up.

const AI_ROUTES = [
  [[65, 0], [150, 0], [250, 0], [360, 0]],
  [[65, -10], [150, -10], [250, -10], [360, -10]],

  [[65, 0], [120, 0], [120, -85], [230, -85]],
  [[65, 0], [120, 0], [120, 85], [230, 85]],

  [[65, 0], [120, 0], [120, 85], [230, 85]],
  [[65, 0], [120, 0], [120, -85], [230, -85]],

  [[60, 0], [115, -15], [185, -75], [300, -135]],
  [[60, 0], [115, 15], [185, 75], [300, 135]],

  [[60, 0], [115, -15], [185, 75], [300, 135]],
  [[60, 0], [115, 15], [185, -75], [300, -135]],

  [[55, 0], [110, -45], [165, 40], [230, -35], [320, 0]],
  [[55, 0], [110, 45], [165, -40], [230, 35], [320, 0]],

  [[55, 0], [120, 65], [185, -65], [250, 65], [340, -65]],
  [[55, 0], [120, -65], [185, 65], [250, -65], [340, 65]],

  [[60, 0], [130, -35], [220, -90], [320, -120]],
  [[60, 0], [130, 35], [220, 90], [320, 120]],

  [[65, 0], [130, 0], [200, -75], [310, -110]],
  [[65, 0], [130, 0], [200, 75], [310, 110]],

  [[60, 0], [120, -55], [180, 0], [240, -80], [340, -100]],
  [[60, 0], [120, 55], [180, 0], [240, 80], [340, 100]],

  [[65, 0], [145, 0], [190, -20], [145, -20]],
  [[65, 0], [145, 0], [190, 20], [145, 20]]
];

const rooms = {};

function makeRoomCode() {
  return Math.random().toString(36).substring(2, 6).toUpperCase();
}

function getRoom(code) {
  return rooms[String(code || "").toUpperCase()];
}

function getPlayer(room, id) {
  return room.players[id] || room.aiPlayers[id] || null;
}

function getQB(room) {
  return Object.values(room.players).find(p => p.role === "qb") || room.autoQB;
}

function getReceivers(room) {
  return [
    ...Object.values(room.players).filter(p => p.role === "wr"),
    ...Object.values(room.aiPlayers).filter(p => p.role === "wr")
  ].sort((a, b) => a.joinOrder - b.joinOrder);
}

function getDefenders(room) {
  return [
    ...Object.values(room.players).filter(p => p.role === "cb"),
    ...Object.values(room.aiPlayers).filter(p => p.role === "cb")
  ];
}

function hasHumanQB(room) {
  return Object.values(room.players).some(p => p.role === "qb");
}

function roomInfo(room) {
  const players = [
    ...Object.values(room.players).map(p => ({ ...p })),
    ...Object.values(room.aiPlayers).map(p => ({ ...p }))
  ];

  if (!hasHumanQB(room)) {
    players.push({
      ...room.autoQB,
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
    aiReceiverEnabled: room.aiReceiverEnabled,
    aiCornerbackEnabled: room.aiCornerbackEnabled,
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
  const hasReceiver = getReceivers(room).length > 0;

  return players.length >= 1 &&
    players.length <= MAX_PLAYERS &&
    players.every(p => p.role && p.ready) &&
    hasReceiver;
}

function clearRoomTimers(room) {
  clearInterval(room.countdownTimer);
  clearInterval(room.aiTimer);
  clearTimeout(room.ballTimer);
  clearTimeout(room.nextPlayTimer);
}

function broadcastBotMove(room, player) {
  // Movement is disposable: if a client is behind, send the newest position
  // instead of building a queue of old positions.
  io.to(room.code).volatile.emit("playerMoved", {
    id: player.id,
    x: player.x,
    y: player.y
  });
}

function broadcastResetPositions(room) {
  for (const player of [
    ...Object.values(room.players),
    ...Object.values(room.aiPlayers)
  ]) {
    broadcastBotMove(room, player);
  }

  updateRoom(room);
}

function assignNextAIRoute(room) {
  const receiver = room.aiPlayers.AI_WR;
  if (!receiver) return;

  room.aiRouteIndex = (room.aiRouteIndex + 1) % AI_ROUTES.length;

  receiver.route = AI_ROUTES[room.aiRouteIndex];
  receiver.routeStep = 0;
  receiver.routeStartX = receiver.x;
  receiver.routeStartY = receiver.y;
}

function resetPositions(room) {
  const receivers = getReceivers(room);
  const defenders = getDefenders(room);

  for (const player of [
    ...Object.values(room.players),
    ...Object.values(room.aiPlayers)
  ]) {
    if (player.role === "qb") {
      player.x = Math.max(15, room.lineOfScrimmage - QB_OFFSET);
      player.y = 250;
    } else if (player.role === "wr") {
      const index = receivers.findIndex(p => p.id === player.id);
      player.x = Math.max(15, room.lineOfScrimmage - 35);
      player.y = index % 2 === 0 ? 180 : 320;
    } else if (player.role === "cb") {
      const index = defenders.findIndex(p => p.id === player.id);
      player.x = Math.min(885, room.lineOfScrimmage + 40);
      player.y = index % 2 === 0 ? 180 : 320;
    }

    player.vx = 0;
    player.vy = 0;
    player.lastMoveAt = Date.now();
    player.calling = false;
    player.lastCall = 0;
    player.aiThinkAt = 0;

    if (player.id === "AI_WR") {
      player.routeStep = 0;
    }
  }

  room.autoQB.x = Math.max(15, room.lineOfScrimmage - QB_OFFSET);
  room.autoQB.y = 250;

  room.ballPosition = null;
  room.ballInFlight = false;
  room.ballCarrier = null;
  room.hasCaughtBall = false;
  room.passTarget = null;
  room.aiPassAt = Date.now() + 1100;

  io.to(room.code).emit("clearBall");
  broadcastResetPositions(room);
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
  room.passTarget = null;
  room.aiPassAt = Date.now() + 1100;
  room.aiCornerbackReactUntil = Date.now() + 300;

  assignNextAIRoute(room);

  io.to(room.code).emit("clearBall");
  io.to(room.code).emit("playStarted", roomInfo(room));

  updateRoom(room);
}

function calculateLeadTarget(receiver, startX, startY, bullet = false) {
  const speed = (bullet ? BULLET_SPEED : BALL_SPEED) * 1000 / BALL_UPDATE_RATE;

  let vx = receiver.vx || 0;
  let vy = receiver.vy || 0;

  if (Date.now() - (receiver.lastMoveAt || 0) > 150) {
    vx = 0;
    vy = 0;
  }

  let flightTime = Math.hypot(
    receiver.x - startX,
    receiver.y - startY
  ) / speed;

  flightTime = Math.min(flightTime, 1.5);

  let targetX = receiver.x;
  let targetY = receiver.y;

  for (let i = 0; i < 3; i++) {
    targetX = receiver.x + vx * flightTime;
    targetY = receiver.y + vy * flightTime;

    targetX = Math.max(15, Math.min(885, targetX));
    targetY = Math.max(20, Math.min(480, targetY));

    flightTime = Math.hypot(
      targetX - startX,
      targetY - startY
    ) / speed;
  }

  return { x: targetX, y: targetY };
}

function checkForInterception(room, target) {
  const defenders = getDefenders(room);

  for (const defender of defenders) {
    const distance = Math.hypot(
      defender.x - target.x,
      defender.y - target.y
    );

    if (distance <= INTERCEPTION_DISTANCE) {
      let chance = 0.35;

      if (distance <= 17) chance = 0.65;
      if (distance <= 10) chance = 0.85;

      if (Math.random() < chance) {
        return defender;
      }
    }
  }

  return null;
}

function checkForTackle(room) {
  if (
    !room.playStarted ||
    room.playEnded ||
    !room.hasCaughtBall ||
    !room.ballCarrier
  ) return;

  const carrier = getPlayer(room, room.ballCarrier);
  if (!carrier) return;

  if (carrier.x >= TOUCHDOWN_LINE) {
    endPlay(room, "touchdown");
    return;
  }

  for (const defender of getDefenders(room)) {
    const distance = Math.hypot(
      defender.x - carrier.x,
      defender.y - carrier.y
    );

    if (distance <= TACKLE_DISTANCE) {
      endPlay(room, "tackled");
      return;
    }
  }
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

  let newSpot = room.lineOfScrimmage;

  if (reason === "tackled" && room.ballCarrier) {
    const carrier = getPlayer(room, room.ballCarrier);

    if (carrier) {
      newSpot = Math.max(room.lineOfScrimmage, carrier.x);

      if (carrier.x >= TOUCHDOWN_LINE) {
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
    if (room.driveOver || Object.keys(room.players).length < 1) return;

    room.playEnded = false;
    resetPositions(room);
    startCountdown(room);
  }, 2500);
}

function endPlay(room, reason) {
  if (room.playEnded) return;

  room.playEnded = true;
  room.playStarted = false;

  clearTimeout(room.ballTimer);

  io.to(room.code).emit("playEnded", { reason });

  if ([
    "incomplete",
    "tackled",
    "touchdown",
    "interception"
  ].includes(reason)) {
    finishDown(room, reason);
  }

  updateRoom(room);
}

function throwPass(room, target, bullet = false) {
  if (!room.playStarted || room.playEnded || room.ballInFlight || room.hasCaughtBall) return;

  const qb = getQB(room);
  if (!qb) return;

  const ballStartX = qb.x;
  const ballStartY = qb.y;

  const passTarget = {
    x: Math.max(15, Math.min(885, Number(target.x))),
    y: Math.max(20, Math.min(480, Number(target.y)))
  };

  if (!Number.isFinite(passTarget.x) || !Number.isFinite(passTarget.y)) return;

  const passSpeed = bullet ? BULLET_SPEED : BALL_SPEED;
  const startedAt = Date.now();

  let ballX = ballStartX;
  let ballY = ballStartY;

  room.ballInFlight = true;
  room.ballPosition = { x: ballX, y: ballY };
  room.passTarget = passTarget;

  io.to(room.code).emit("passThrown", {
    startX: ballX,
    startY: ballY,
    targetX: passTarget.x,
    targetY: passTarget.y,
    flightTime: MAX_FLIGHT_TIME,
    bullet
  });

  function updateBall() {
    if (!room.playStarted || room.playEnded) {
      room.ballInFlight = false;
      return;
    }

    const dx = passTarget.x - ballX;
    const dy = passTarget.y - ballY;
    const distance = Math.hypot(dx, dy);

    if (distance <= passSpeed) {
      ballX = passTarget.x;
      ballY = passTarget.y;

      room.ballInFlight = false;
      room.ballPosition = { x: ballX, y: ballY };

      io.to(room.code).emit("ballPosition", {
        x: ballX,
        y: ballY
      });

      const interceptor = checkForInterception(room, passTarget);

      if (interceptor) {
        io.to(room.code).emit("ballIntercepted", {
          defenderId: interceptor.id
        });

        endPlay(room, "interception");
        return;
      }

      const receivers = getReceivers(room);

      const caughtBy = receivers.find(receiver =>
        Math.hypot(receiver.x - ballX, receiver.y - ballY) <= CATCH_DISTANCE
      );

      if (caughtBy) {
        room.hasCaughtBall = true;
        room.ballCarrier = caughtBy.id;

        io.to(room.code).emit("ballCaught", {
          receiverId: caughtBy.id
        });

        checkForTackle(room);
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

    ballX += (dx / distance) * passSpeed;
    ballY += (dy / distance) * passSpeed;

    room.ballPosition = { x: ballX, y: ballY };

    io.to(room.code).emit("ballPosition", {
      x: ballX,
      y: ballY
    });

    room.ballTimer = setTimeout(updateBall, BALL_UPDATE_RATE);
  }

  updateBall();
}

function moveToward(player, targetX, targetY, maxStep, maxX = PLAYER_MAX_X) {
  const dx = targetX - player.x;
  const dy = targetY - player.y;
  const distance = Math.hypot(dx, dy);

  if (distance < 1) return false;

  const step = Math.min(maxStep, distance);

  player.x += (dx / distance) * step;
  player.y += (dy / distance) * step;

  player.x = Math.max(15, Math.min(maxX, player.x));
  player.y = Math.max(20, Math.min(480, player.y));

  return true;
}

function updateAIReceiver(room, now) {
  const receiver = room.aiPlayers.AI_WR;
  if (!receiver) return;

  if (room.ballInFlight && room.passTarget && !room.hasCaughtBall) {
    const moved = moveToward(
      receiver,
      room.passTarget.x,
      room.passTarget.y,
      AI_WR_SPEED
    );

    if (moved) broadcastBotMove(room, receiver);
    return;
  }

  if (room.ballCarrier === "AI_WR") {
    moveToward(
      receiver,
      CARRIER_MAX_X,
      250,
      AI_WR_CARRY_SPEED,
      CARRIER_MAX_X
    );

    broadcastBotMove(room, receiver);
    checkForTackle(room);
    return;
  }

  if (room.hasCaughtBall) return;
  if (!receiver.route || !receiver.route.length) return;

  let step = receiver.routeStep || 0;
  if (step >= receiver.route.length) return;

  const waypoint = receiver.route[step];

  const targetX = Math.min(
    FIELD_END - 10,
    receiver.routeStartX + waypoint[0]
  );

  const targetY = Math.max(
    25,
    Math.min(475, receiver.routeStartY + waypoint[1])
  );

  const distance = Math.hypot(
    targetX - receiver.x,
    targetY - receiver.y
  );

  if (distance <= 12) {
    receiver.routeStep++;
    if (receiver.routeStep >= receiver.route.length) return;
  }

  const nextWaypoint = receiver.route[receiver.routeStep];
  if (!nextWaypoint) return;

  const nextX = Math.min(
    FIELD_END - 10,
    receiver.routeStartX + nextWaypoint[0]
  );

  const nextY = Math.max(
    25,
    Math.min(475, receiver.routeStartY + nextWaypoint[1])
  );

  const oldX = receiver.x;
  const oldY = receiver.y;

  const moved = moveToward(
    receiver,
    nextX,
    nextY,
    AI_WR_SPEED
  );

  if (moved) {
    receiver.vx = (receiver.x - oldX) * 20;
    receiver.vy = (receiver.y - oldY) * 20;
    receiver.lastMoveAt = now;

    broadcastBotMove(room, receiver);
  }
}

function updateAI(room) {
  if (!room.playStarted || room.playEnded) return;

  const now = Date.now();
  const aiReceiver = room.aiPlayers.AI_WR;
  const aiCornerback = room.aiPlayers.AI_CB;

  if (aiReceiver) {
    updateAIReceiver(room, now);
  }

  if (aiCornerback && now >= (room.aiCornerbackReactUntil || 0)) {
    const carrier = room.hasCaughtBall
      ? getPlayer(room, room.ballCarrier)
      : null;

    let targetX;
    let targetY;
    let speed;

    if (carrier) {
      targetX = carrier.x;
      targetY = carrier.y;

      speed = carrier.isAI
        ? AI_CB_VS_AI_WR_CHASE_SPEED
        : AI_CB_CHASE_SPEED;

    } else if (room.ballInFlight && room.passTarget) {
      targetX = room.passTarget.x;
      targetY = room.passTarget.y;

      const receivers = getReceivers(room);

      const targetReceiver = receivers.reduce((closest, current) => {
        if (!closest) return current;

        const closestDistance = Math.hypot(
          closest.x - room.passTarget.x,
          closest.y - room.passTarget.y
        );

        const currentDistance = Math.hypot(
          current.x - room.passTarget.x,
          current.y - room.passTarget.y
        );

        return currentDistance < closestDistance ? current : closest;
      }, null);

      speed = targetReceiver?.isAI
        ? AI_CB_VS_AI_WR_SPEED
        : AI_CB_COVER_SPEED;

    } else {
      const receivers = getReceivers(room);

      if (receivers.length) {
        const receiver = receivers.reduce((closest, current) => {
          const d1 = Math.hypot(
            closest.x - aiCornerback.x,
            closest.y - aiCornerback.y
          );

          const d2 = Math.hypot(
            current.x - aiCornerback.x,
            current.y - aiCornerback.y
          );

          return d2 < d1 ? current : closest;
        });

        targetX = Math.max(
          room.lineOfScrimmage + 12,
          receiver.x + 18
        );

        targetY = receiver.y + (receiver.y < 250 ? 22 : -22);

        speed = receiver.isAI
          ? AI_CB_VS_AI_WR_SPEED
          : AI_CB_COVER_SPEED;

      } else {
        targetX = room.lineOfScrimmage + 40;
        targetY = 250;
        speed = AI_CB_COVER_SPEED;
      }
    }

    const moved = moveToward(
      aiCornerback,
      targetX,
      targetY,
      speed
    );

    if (!carrier && !room.ballInFlight) {
      aiCornerback.x = Math.max(
        room.lineOfScrimmage + 12,
        aiCornerback.x
      );
    }

    if (moved) {
      broadcastBotMove(room, aiCornerback);
      checkForTackle(room);
    }
  }

  if (
    !hasHumanQB(room) &&
    aiReceiver &&
    !getReceivers(room).some(p => !p.isAI) &&
    !room.ballInFlight &&
    !room.hasCaughtBall &&
    now >= room.aiPassAt
  ) {
    room.aiPassAt = now + 5000;

    const target = calculateLeadTarget(
      aiReceiver,
      getQB(room).x,
      getQB(room).y,
      false
    );

    throwPass(room, target, false);
  }
}

function createAIPlayers(room) {
  room.aiPlayers = {};

  if (room.aiReceiverEnabled) {
    room.aiPlayers.AI_WR = {
      id: "AI_WR",
      role: "wr",
      x: Math.max(15, room.lineOfScrimmage - 35),
      y: 180,
      vx: 0,
      vy: 0,
      joinOrder: 999,
      ready: true,
      isAI: true,
      lastMoveAt: Date.now(),
      route: null,
      routeStep: 0,
      routeStartX: 0,
      routeStartY: 0
    };
  }

  if (room.aiCornerbackEnabled) {
    room.aiPlayers.AI_CB = {
      id: "AI_CB",
      role: "cb",
      x: Math.min(885, room.lineOfScrimmage + 40),
      y: 180,
      vx: 0,
      vy: 0,
      joinOrder: 999,
      ready: true,
      isAI: true,
      lastMoveAt: Date.now(),
      aiThinkAt: 0
    };
  }
}

io.on("connection", socket => {
  socket.on("requestRoomState", () => {
    const room = getRoom(socket.data.roomCode);
    if (!room) return;

    socket.emit("roomUpdate", roomInfo(room));
  });

  // Echo the client's timestamp so it can measure round-trip network latency.
  socket.on("pingCheck", clientTime => {
    socket.emit("pingResult", clientTime);
  });

  socket.on("createRoom", (settings, callback) => {
    if (typeof settings === "function") {
      callback = settings;
      settings = {};
    }

    settings = settings || {};

    let code = makeRoomCode();
    while (rooms[code]) code = makeRoomCode();

    const room = {
      code,
      players: {},
      aiPlayers: {},
      aiReceiverEnabled: Boolean(settings.aiReceiverEnabled),
      aiCornerbackEnabled: Boolean(settings.aiCornerbackEnabled),

      autoQB: {
        id: "AUTO_QB",
        role: "qb",
        x: Math.max(15, FIELD_START - QB_OFFSET),
        y: 250,
        isAutomatic: true
      },

      nextJoinOrder: 0,
      playStarted: false,
      playEnded: false,
      countdownStarted: false,
      hasCaughtBall: false,
      ballInFlight: false,
      ballCarrier: null,
      ballPosition: null,
      passTarget: null,
      aiPassAt: 0,
      aiRouteIndex: -1,
      aiCornerbackReactUntil: 0,
      down: 1,
      yardsToGo: 40,
      lineOfScrimmage: FIELD_START,
      midfieldReached: false,
      driveOver: false
    };

    createAIPlayers(room);
    rooms[code] = room;

    room.aiTimer = setInterval(() => updateAI(room), 50);

    socket.join(code);
    socket.data.roomCode = code;

    if (typeof callback === "function") {
      callback({ success: true, code });
    }

    socket.emit("roomCreated", { code });
    updateRoom(room);
  });

  socket.on("joinRoom", (code, callback) => {
    const room = getRoom(code);

    if (!room) {
      if (typeof callback === "function") {
        callback({ success: false, message: "Room not found." });
      }
      socket.emit("joinError", "Room not found.");
      return;
    }

    if (room.playStarted || room.countdownStarted || room.driveOver) {
      if (typeof callback === "function") {
        callback({ success: false, message: "The game has already started." });
      }
      socket.emit("joinError", "The game has already started.");
      return;
    }

    if (Object.keys(room.players).length >= MAX_PLAYERS) {
      if (typeof callback === "function") {
        callback({ success: false, message: "Room is full." });
      }
      socket.emit("joinError", "Room is full.");
      return;
    }

    socket.join(room.code);
    socket.data.roomCode = room.code;

    if (typeof callback === "function") {
      callback({ success: true, code: room.code });
    }

    socket.emit("roomJoined", { code: room.code });
    updateRoom(room);
  });

  socket.on("setAIOptions", settings => {
    const room = getRoom(socket.data.roomCode);
    if (!room || room.playStarted || room.countdownStarted || room.driveOver) return;

    room.aiReceiverEnabled = Boolean(settings?.aiReceiverEnabled);
    room.aiCornerbackEnabled = Boolean(settings?.aiCornerbackEnabled);

    createAIPlayers(room);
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

    if (!getReceivers(room).length) {
      socket.emit("readyError", "You need a Wide Receiver or the AI Receiver enabled.");
      return;
    }

    player.ready = Boolean(ready);
    updateRoom(room);

    if (allPlayersReady(room)) startCountdown(room);
  });

  socket.on("playerMove", data => {
    const room = getRoom(socket.data.roomCode);
    if (!room || !data || !room.playStarted || room.playEnded) return;

    const player = getPlayer(room, socket.id);
    if (!player || player.isAI) return;

    let x = Number(data.x);
    let y = Number(data.y);

    if (!Number.isFinite(x) || !Number.isFinite(y)) return;

    const maxX = player.role === "qb"
      ? Math.max(15, room.lineOfScrimmage - QB_LINE_GAP)
      : PLAYER_MAX_X;

    x = Math.max(15, Math.min(maxX, x));
    y = Math.max(20, Math.min(480, y));

    const now = Date.now();
    const elapsed = Math.max(0.016, (now - player.lastMoveAt) / 1000);

    let vx = (x - player.x) / elapsed;
    let vy = (y - player.y) / elapsed;

    const velocity = Math.hypot(vx, vy);

    if (velocity > 600) {
      vx = (vx / velocity) * 600;
      vy = (vy / velocity) * 600;
    }

    player.vx = player.vx * 0.35 + vx * 0.65;
    player.vy = player.vy * 0.35 + vy * 0.65;

    player.x = x;
    player.y = y;
    player.lastMoveAt = now;

    // Do not queue stale movement packets when a connection is congested.
    io.to(room.code).volatile.emit("playerMoved", {
      id: player.id,
      x: player.x,
      y: player.y
    });

    checkForTackle(room);
  });

  socket.on("passToPoint", data => {
    const room = getRoom(socket.data.roomCode);
    if (!room || !room.playStarted || room.playEnded) return;

    const player = getPlayer(room, socket.id);
    if (!player || player.role !== "qb") return;

    if (!data || !Number.isFinite(Number(data.x)) ||
        !Number.isFinite(Number(data.y))) return;

    throwPass(room, {
      x: Number(data.x),
      y: Number(data.y)
    }, Boolean(data.bullet));
  });

  socket.on("callForPass", data => {
    const room = getRoom(socket.data.roomCode);
    if (!room || !room.playStarted || room.playEnded ||
        room.ballInFlight || room.hasCaughtBall) return;

    if (hasHumanQB(room)) return;

    const receiver = getPlayer(room, socket.id);
    if (!receiver || receiver.role !== "wr" || receiver.isAI) return;

    if (!getReceivers(room).includes(receiver)) return;

    const isBullet = Boolean(data && data.bullet);

    const target = calculateLeadTarget(
      receiver,
      getQB(room).x,
      getQB(room).y,
      isBullet
    );

    throwPass(room, target, isBullet);
  });

  socket.on("restartDrive", () => {
    const room = getRoom(socket.data.roomCode);
    if (!room || !room.driveOver) return;

    clearTimeout(room.ballTimer);
    clearTimeout(room.nextPlayTimer);

    room.playStarted = false;
    room.playEnded = false;
    room.countdownStarted = false;
    room.hasCaughtBall = false;
    room.ballInFlight = false;
    room.ballCarrier = null;
    room.ballPosition = null;
    room.passTarget = null;

    room.down = 1;
    room.yardsToGo = 40;
    room.lineOfScrimmage = FIELD_START;
    room.midfieldReached = false;
    room.driveOver = false;

    for (const player of Object.values(room.players)) {
      player.ready = Boolean(player.role);
    }

    resetPositions(room);
    startCountdown(room);
  });

  socket.on("backToLobby", () => {
    const room = getRoom(socket.data.roomCode);
    if (!room) return;

    clearTimeout(room.ballTimer);
    clearTimeout(room.nextPlayTimer);

    room.playStarted = false;
    room.playEnded = false;
    room.countdownStarted = false;
    room.hasCaughtBall = false;
    room.ballInFlight = false;
    room.ballCarrier = null;
    room.ballPosition = null;
    room.passTarget = null;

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

    createAIPlayers(room);

    io.to(room.code).emit("playerLeft");
    updateRoom(room);
  });

  socket.on("disconnect", () => {
    const room = getRoom(socket.data.roomCode);
    if (!room) return;

    delete room.players[socket.id];

    clearInterval(room.countdownTimer);
    clearTimeout(room.ballTimer);
    clearTimeout(room.nextPlayTimer);

    if (Object.keys(room.players).length === 0) {
      clearRoomTimers(room);
      delete rooms[room.code];
    } else {
      room.playStarted = false;
      room.playEnded = false;
      room.countdownStarted = false;
      room.hasCaughtBall = false;
      room.ballInFlight = false;
      room.ballCarrier = null;
      room.ballPosition = null;
      room.passTarget = null;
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
