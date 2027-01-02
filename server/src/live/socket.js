import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import { Server } from 'socket.io';
import { isAllowedOrigin } from '../config/origins.js';
import { isFromWebsite } from '../middleware/website.middleware.js';
import { AuthService } from '../services/auth.service.js';
import { readAccessToken } from '../utils/authCookies.js';
import { logger } from '../utils/logger.js';
import { roomOf, setLiveServer } from './events.js';

/** How often a sign-in that was ended some other way than signing out is noticed. */
const CHECK_EVERY = 30_000;

/**
 * The live connection. The sign-in cookie of the handshake alone decides which account a socket belongs to, and it
 * ends together with that sign-in.
 */
export function attachLive(httpServer, { checkEvery = CHECK_EVERY } = {}) {
  const io = new Server(httpServer, {
    cors: { origin: (origin, callback) => callback(null, isAllowedOrigin(origin)), credentials: true },
    // Browsers do not apply CORS to WebSockets, so a foreign page is turned away here.
    allowRequest: (req, callback) => callback(null, isAllowedOrigin(req.headers.origin) && isFromWebsite(req)),
  });
  io.engine.use(cookieParser());

  io.use(async (socket, next) => {
    const token = readAccessToken(socket.request);
    try {
      const user = await AuthService.userFromAccessToken(token);
      if (user) {
        const { sessionId, exp } = jwt.decode(token);
        Object.assign(socket.data, { userId: user.id, sessionId, token, expiresAt: exp * 1000 });
        socket.join(roomOf(user.id));
      }
    } catch (error) {
      logger.warn(`[Live] Could not check the session: ${error.message}`);
    }
    next();
  });

  io.on('connection', (socket) => {
    socket.emit('live:ready', { signedIn: Boolean(socket.data.userId) });
    if (!socket.data.userId) return;
    const end = () => socket.disconnect(true);
    const expiry = setTimeout(end, Math.min(2 ** 31 - 1, Math.max(0, socket.data.expiresAt - Date.now())));
    const check = setInterval(async () => {
      try {
        if (!(await AuthService.userFromAccessToken(socket.data.token))) end();
      } catch {
        // A database that does not answer says nothing about the sign-in.
      }
    }, checkEvery);
    socket.on('disconnect', () => {
      clearTimeout(expiry);
      clearInterval(check);
    });
  });

  setLiveServer(io);
  return io;
}
