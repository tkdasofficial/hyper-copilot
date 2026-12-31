import type { Request, Response, NextFunction } from 'express';

export interface VerifiedUser {
  uid: string;
  email?: string;
  emailVerified: boolean;
  name?: string;
}

export interface AuthedRequest extends Request {
  user?: VerifiedUser;
}

/**
 * Firebase authentication has been removed from this workspace.
 * Protected server endpoints fail closed with HTTP 401 until an auth provider
 * (such as Supabase Auth) is wired in.
 */
export async function requireAuth(_req: AuthedRequest, res: Response, _next: NextFunction): Promise<void> {
  res.status(401).json({ error: 'Authentication required. No auth provider is currently configured.' });
}

/**
 * Allows chat, diagnostics, and ZIP endpoints to operate in local/guest mode
 * while keeping the owner-scoping interface intact.
 */
export async function optionalAuth(_req: AuthedRequest, _res: Response, next: NextFunction): Promise<void> {
  next();
}
