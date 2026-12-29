/**
 * DevMind OS Real Intelligence API Client
 * Interacts with backend REST services for AST parsing, vector RAG search, 
 * multi-agent swarms, security scanning, digital twin simulation, and AI Radar.
 */

import { API_BASE_URL } from '../config/apiConfig';

const API_BASE = API_BASE_URL;

export class DevMindApi {
  static async request(endpoint, options = {}) {
    const token = localStorage.getItem('devmind_access_token');
    const headers = {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...options.headers,
    };

    const response = await fetch(`${API_BASE}${endpoint}`, {
      credentials: 'include',
      ...options,
      headers,
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(errorData.message || `HTTP Error ${response.status}`);
    }

    const json = await response.json();
    return json.data;
  }

  // 1. Repository Intelligence & AST & AI Radar
  static async getRepoStats(repoId = 'devmind-os-main') {
    return this.request(`/intelligence/${repoId}/stats`);
  }

  static async getAIRadarReport() {
    return this.request('/intelligence/radar/report');
  }

  static async triggerRepoScan(repositoryId, repoUrl) {
    return this.request('/intelligence/scan', {
      method: 'POST',
      body: JSON.stringify({ repositoryId, repoUrl }),
    });
  }

  static async parseFileAst(filePath) {
    const query = filePath ? `?filePath=${encodeURIComponent(filePath)}` : '';
    return this.request(`/intelligence/ast/parse${query}`);
  }

  static async getArchitectureGraph() {
    return this.request('/intelligence/architecture/graph');
  }

  // 2. AI Reasoning & RAG
  static async askQuestion(question) {
    return this.request('/reasoning/ask', {
      method: 'POST',
      body: JSON.stringify({ question }),
    });
  }

  static async searchSemanticCode(query) {
    return this.request('/reasoning/search', {
      method: 'POST',
      body: JSON.stringify({ query }),
    });
  }

  static async explainCode(targetPath, symbolName) {
    return this.request('/reasoning/explain', {
      method: 'POST',
      body: JSON.stringify({ targetPath, symbolName }),
    });
  }

  static async analyzeImpact(targetFilePath) {
    return this.request('/reasoning/impact', {
      method: 'POST',
      body: JSON.stringify({ targetFilePath }),
    });
  }

  static async generateDocs() {
    return this.request('/reasoning/generate-docs', {
      method: 'POST',
    });
  }

  // 3. Multi-Agent Swarm System
  static async dispatchAgentPrompt(prompt, context) {
    return this.request('/agents/dispatch', {
      method: 'POST',
      body: JSON.stringify({ prompt, context }),
    });
  }

  static async listAgents() {
    return this.request('/agents/list');
  }

  static async getAgentHistory() {
    return this.request('/agents/history');
  }

  // 4. Enterprise Security & Quality
  static async getSecurityReport(repoId = 'devmind-os-main') {
    return this.request(`/enterprise/${repoId}/security`);
  }

  static async getQualityReport(repoId = 'devmind-os-main') {
    return this.request(`/enterprise/${repoId}/quality`);
  }

  static async getPerformanceReport(repoId = 'devmind-os-main') {
    return this.request(`/enterprise/${repoId}/performance`);
  }

  static async getDevOpsReport(repoId = 'devmind-os-main') {
    return this.request(`/enterprise/${repoId}/devops`);
  }

  static async getMonitoringStatus() {
    return this.request('/enterprise/monitoring/status');
  }

  // 5. Software Digital Twin
  static async simulateTwinChange(action, target) {
    return this.request('/twin/simulate', {
      method: 'POST',
      body: JSON.stringify({ action, target }),
    });
  }

  static async getDigitalTwinGraph(repoId = 'devmind-os-main') {
    return this.request(`/twin/${repoId}/graph`);
  }

  static async generateDigitalTwinReport(target, action) {
    return this.request('/twin/report', {
      method: 'POST',
      body: JSON.stringify({ target, action }),
    });
  }
}
