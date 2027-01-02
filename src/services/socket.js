import { io } from 'socket.io-client';
import { BACKEND_URL } from '../config/apiConfig';

const SOCKET_URL = BACKEND_URL;

class SocketService {
  socket = null;

  connect() {
    if (!this.socket) {
      this.socket = io(SOCKET_URL, {
        autoConnect: true,
        // The sign-in cookie says whose events to send.
        withCredentials: true,
        reconnection: true,
        reconnectionDelay: 1000,
      });

      this.socket.on('connect', () => {
        console.log('[DevMind OS Telemetry] Socket.IO Connected:', this.socket?.id);
      });

      this.socket.on('disconnect', (reason) => {
        console.log('[DevMind OS Telemetry] Socket.IO Disconnected');
        // The server ends a socket whose sign-in ran out. It does not come back by itself.
        if (reason === 'io server disconnect') this.renew();
      });
    }

    return this.socket;
  }

  /** Renews the sign-in if it can be, then connects again. */
  async renew() {
    await fetch(`${BACKEND_URL}/auth/me`, { credentials: 'include' }).catch(() => {});
    this.socket?.disconnect().connect();
  }

  disconnect() {
    if (this.socket) {
      this.socket.disconnect();
      this.socket = null;
    }
  }

  askReasoningQuestion(question, repositoryId) {
    this.connect().emit('ask_reasoning_question', { question, repositoryId });
  }

  dispatchMultiAgentPrompt(prompt) {
    this.connect().emit('dispatch_multi_agent_prompt', { prompt });
  }

  executeTwinSimulation(action, target) {
    this.connect().emit('execute_twin_simulation', { action, target });
  }
}

export const socketService = new SocketService();
