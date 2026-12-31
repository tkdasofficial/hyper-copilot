import crypto from 'node:crypto';

const SALT = 'crawl-agent-vault-v1';

export interface EncryptedPayload {
  ciphertext: string;
  iv: string;
  authTag: string;
  maskedPreview: string;
}

function getDerivedKey(): Buffer | null {
  const raw = process.env.SECRET_VAULT_KEY;
  if (!raw || raw.trim().length < 16) {
    return null;
  }
  return crypto.scryptSync(raw.trim(), SALT, 32);
}

export function isVaultConfigured(): boolean {
  return getDerivedKey() !== null;
}

export function maskSecretValue(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length <= 6) {
    return '••••••';
  }
  const prefix = trimmed.slice(0, Math.min(4, trimmed.length - 4));
  const suffix = trimmed.slice(-4);
  return `${prefix}••••••••${suffix}`;
}

export function encryptSecret(plaintext: string): EncryptedPayload {
  const key = getDerivedKey();
  if (!key) {
    throw new Error(
      'Secret Vault encryption key is not configured on the server. Set SECRET_VAULT_KEY (at least 16 characters) in Settings > Secrets to enable persistent encrypted storage.',
    );
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    ciphertext: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    maskedPreview: maskSecretValue(plaintext),
  };
}

export function decryptSecret(payload: { ciphertext: string; iv: string; authTag: string }): string {
  const key = getDerivedKey();
  if (!key) {
    throw new Error('SECRET_VAULT_KEY is not configured on the server.');
  }
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(payload.iv, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(payload.authTag, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(payload.ciphertext, 'base64')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}
