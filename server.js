function roomInfo(room, viewer = null) {
  syncRoles(room);

  const players = [
    ...Object.values(room.players).map(p => ({ ...p })),
    ...getActiveAIPlayers(room).map(p => ({ ...p }))
  ];

  if (!hasHumanQB(room)) {
    players.push({
      ...room.autoQB,
      ready: true,
      isAutomatic: true,
      team: room.possessionTeam
    });
  }

  const canSeeRoute = Boolean(
    viewer &&
    (
      viewer.team === room.possessionTeam ||
      viewer.offensiveRole === "alltimeqb"
    )
  );

  return {
    code: room.code,
    players,
    playerCount: Object.keys(room.players).length,
    readyCount: Object.values(room.players).filter(p => p.ready).length,
    allPlayersReady: allPlayersReady(room),
    humanOffenseCount: getOffensivePlayers(room).length,

    gameMode: room.gameMode,
    hasStartedGame: room.hasStartedGame,

    chatMessages: room.chatMessages.slice(-40),

    aiReceiverAEnabled: room.aiReceiverAEnabled,
    aiCornerbackAEnabled: room.aiCornerbackAEnabled,
    aiReceiverBEnabled: room.aiReceiverBEnabled,
    aiCornerbackBEnabled: room.aiCornerbackBEnabled,

    playStarted: room.playStarted,
    playEnded: room.playEnded,
    countdownStarted: room.countdownStarted,

    down: room.down,
    yardsToGo: room.yardsToGo,
    lineOfScrimmage: room.lineOfScrimmage,
    midfieldReached: room.midfieldReached,
    driveOver: room.driveOver,

    teamAScore: room.teamAScore,
    teamBScore: room.teamBScore,
    possessionTeam: room.possessionTeam,
    offenseDirection: getDirection(room.possessionTeam),
    quarter: room.quarter,
    overtime: room.overtime,
    overtimeNumber: room.overtimeNumber,
    gameOver: room.gameOver,
    gameWinner: room.gameWinner,

    qbTimeLeft: room.qbTimeLeft,
    routePreview: canSeeRoute ? getRoutePreview(room) : null,

    fieldGoalDecisionPending: room.fieldGoalDecisionPending,
    fieldGoalMode: room.fieldGoalMode,
    fieldGoalDistance: room.fieldGoalDistance,
    fieldGoalDecisionMade: room.fieldGoalDecisionMade
  };
}
