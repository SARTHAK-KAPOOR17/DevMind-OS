import { prisma } from '../config/database.js';
import { ApiError } from '../middleware/error.middleware.js';
import { GitProvider, OrgRole } from '@prisma/client';
import { seenBy } from './org.service.js';

const WRITERS = [OrgRole.OWNER, OrgRole.ADMIN, OrgRole.DEVELOPER];

export class RepoService {
  static async connectRepo(data, userId) {
    const project = await prisma.project.findFirst({
      where: { id: data.projectId, organization: seenBy(userId) },
      select: { organization: { select: { members: { where: { userId, status: 'active' }, select: { role: true } } } } },
    });
    if (!project) throw new ApiError(404, 'Project not found');
    if (!WRITERS.includes(project.organization.members[0]?.role)) {
      throw new ApiError(403, 'Forbidden: Viewers cannot connect a repository');
    }

    const repo = await prisma.repository.create({
      data: {
        projectId: data.projectId,
        name: data.name,
        provider: data.provider || GitProvider.GITHUB,
        repoUrl: data.repoUrl,
        branch: data.branch || 'main',
        loc: 14200,
        codeCoverage: 94.2,
        isConnected: true,
      },
    });

    return repo;
  }

  static async getRepoById(repoId, userId) {
    const repo = await prisma.repository.findFirst({ where: { id: repoId, project: { organization: seenBy(userId) } } });
    if (!repo) {
      throw new ApiError(404, 'Repository not found');
    }
    return repo;
  }

  static async listReposByProject(projectId, userId) {
    const project = await prisma.project.findFirst({ where: { id: projectId, organization: seenBy(userId) }, select: { id: true } });
    if (!project) throw new ApiError(404, 'Project not found');
    return prisma.repository.findMany({ where: { projectId } });
  }
}
