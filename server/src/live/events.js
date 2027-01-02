/** Sends events to the open pages of one account. Without a live server, as in most tests, nothing happens. */
let io = null;

export const roomOf = (userId) => `user:${userId}`;

export const setLiveServer = (server) => (io = server);

export const publish = (userId, event, data) => void io?.to(roomOf(userId)).emit(event, data);

/** Signing out ends the sockets of that sign-in at once. */
export function endSession(sessionId) {
  for (const socket of io?.of('/').sockets.values() ?? []) if (socket.data.sessionId === sessionId) socket.disconnect(true);
}
