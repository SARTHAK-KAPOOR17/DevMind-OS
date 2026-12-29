import { io } from 'socket.io-client';
import { BACKEND_URL } from '../config/apiConfig';

const SOCKET_URL = BACKEND_URL;

class SocketService {
  socket = null;

  connect() {
    if (!this.socket) {
      this.socket = io(SOCKET_URL, {
        autoConnect: true,
        reconnection: true,
        reconnectionAttempts: 5,
        reconnectionDelay: 1000,
      });

      this.socket.on('connect', () => {
        console.log('[DevMind OS Telemetry] Socket.IO Connected:', this.socket?.id);
      });

      this.socket.on('disconnect', () => {
        console.log('[DevMind OS Telemetry] Socket.IO Disconnected');
      });
    }

    return this.socket;
  }

  disconnect() {
    if (this.socket) {
      this.socket.disconnect();
      this.socket = null;
    }
  }

  joinProject(projectId) {
    this.connect().emit('join_project', projectId);
  }

  joinRepoScan(repositoryId) {
    this.connect().emit('join_repo_scan', repositoryId);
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
