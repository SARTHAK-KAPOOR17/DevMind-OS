import { randomBytes } from 'crypto';
import { prisma } from '../config/database.js';
import { ApiError } from '../middleware/error.middleware.js';
import { OrgRole } from '@prisma/client';

/** The condition for an organization that this account may see. */
export const seenBy = (userId) => ({ members: { some: { userId, status: 'active' } } });

export class OrgService {
  static async createOrg(userId, data) {
    const existing = await prisma.organization.findUnique({ where: { slug: data.slug } });
    if (existing) {
      throw new ApiError(409, 'Organization slug already taken');
    }

    const org = await prisma.organization.create({
      data: {
        name: data.name,
        slug: data.slug,
        logo: data.logo,
        plan: data.plan || 'Enterprise OS',
        ownerId: userId,
        members: {
          create: {
            userId,
            role: OrgRole.OWNER,
            status: 'active',
          },
        },
      },
      include: {
        members: true,
      },
    });

    return org;
  }

  static async getOrgById(orgId, userId) {
    const org = await prisma.organization.findFirst({
      where: { id: orgId, ...seenBy(userId) },
      include: {
        members: { include: { user: { select: { id: true, name: true, email: true } } } },
        projects: true,
        teams: true,
      },
    });

    if (!org) {
      throw new ApiError(404, 'Organization not found');
    }

    return org;
  }

  static async listUserOrgs(userId) {
    const memberships = await prisma.teamMember.findMany({
      where: { userId, status: 'active' },
      include: { organization: true },
    });

    return memberships.map((m) => m.organization);
  }

  static async inviteMember(orgId, email, role) {
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 3);

    const token = `inv_${randomBytes(32).toString('base64url')}`;

    const invitation = await prisma.invitation.create({
      data: {
        orgId,
        email,
        role,
        token,
        expiresAt,
      },
    });

    return invitation;
  }
}
