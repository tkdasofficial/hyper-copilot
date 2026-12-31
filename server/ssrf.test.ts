import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isPathInside,
  isPrivateOrReservedIp,
  sanitizeSegment,
  validatePublicUrlSyntax,
} from './ssrf';

test('blocks private, loopback, and metadata IPv4 addresses', () => {
  assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('10.0.0.5'), true);
  assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
  assert.equal(isPrivateOrReservedIp('172.16.4.2'), true);
  assert.equal(isPrivateOrReservedIp('192.168.1.10'), true);
  assert.equal(isPrivateOrReservedIp('93.184.216.34'), false);
  assert.equal(isPrivateOrReservedIp('8.8.8.8'), false);
});

test('validates public URLs and rejects localhost or non-http schemes', () => {
  assert.equal(validatePublicUrlSyntax('https://example.com').ok, true);
  assert.equal(validatePublicUrlSyntax('example.com').ok, true);
  assert.equal(validatePublicUrlSyntax('http://localhost:3000').ok, false);
  assert.equal(validatePublicUrlSyntax('http://127.0.0.1/admin').ok, false);
  assert.equal(validatePublicUrlSyntax('file:///etc/passwd').ok, false);
  assert.equal(validatePublicUrlSyntax('javascript:alert(1)').ok, false);
  assert.equal(validatePublicUrlSyntax('https://user:pass@example.com').ok, false);
});

test('enforces directory path confinement', () => {
  assert.equal(isPathInside('/tmp/ws/p1', '/tmp/ws/p1/src/index.ts'), true);
  assert.equal(isPathInside('/tmp/ws/p1', '/tmp/ws/p2/secret.txt'), false);
  assert.equal(isPathInside('/tmp/ws/p1', '/tmp/ws/p1/../p2/a.ts'), false);
  assert.equal(sanitizeSegment('../../etc/passwd'), '______etc_passwd');
});
