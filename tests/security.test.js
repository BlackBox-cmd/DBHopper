import { hashPassword, verifyPassword, encrypt, decrypt, getEncryptionKeyFingerprint } from '../src/lib/security.js';

describe('Security - Password Hashing', () => {
  test('hashPassword creates a valid salt and hash', () => {
    const password = 'testPassword123!';
    const hash = hashPassword(password);
    expect(hash).toMatch(/^[a-f0-9]{32}:[a-f0-9]{128}$/i);
  });

  test('verifyPassword returns true for correct password', () => {
    const password = 'correctPassword123!';
    const hash = hashPassword(password);
    expect(verifyPassword(password, hash)).toBe(true);
  });

  test('verifyPassword returns false for incorrect password', () => {
    const password = 'correctPassword123!';
    const wrongPassword = 'wrongPassword456!';
    const hash = hashPassword(password);
    expect(verifyPassword(wrongPassword, hash)).toBe(false);
  });

  test('verifyPassword returns false for empty password', () => {
    const password = 'testPassword123!';
    const hash = hashPassword(password);
    expect(verifyPassword('', hash)).toBe(false);
  });

  test('verifyPassword returns false for malformed hash', () => {
    expect(verifyPassword('testPassword', 'invalidHash')).toBe(false);
  });

  test('verifyPassword returns false for null/undefined stored hash', () => {
    expect(verifyPassword('testPassword', null)).toBe(false);
    expect(verifyPassword('testPassword', undefined)).toBe(false);
  });

  test('different passwords produce different hashes', () => {
    const password1 = 'password1';
    const password2 = 'password2';
    const hash1 = hashPassword(password1);
    const hash2 = hashPassword(password2);
    expect(hash1).not.toBe(hash2);
  });

  test('same password with same salt produces same hash', () => {
    const password = 'testPassword123!';
    const salt = '1234567890abcdef1234567890abcdef';
    const hash1 = hashPassword(password, salt);
    const hash2 = hashPassword(password, salt);
    expect(hash1).toBe(hash2);
  });
});

describe('Security - Encryption', () => {
  test('encrypt produces different ciphertexts for same plaintext', () => {
    const plaintext = 'sensitiveData';
    const encrypted1 = encrypt(plaintext);
    const encrypted2 = encrypt(plaintext);
    expect(encrypted1).not.toBe(encrypted2); // Different IVs
  });

  test('decrypt recovers original plaintext', () => {
    const plaintext = 'my secret database password';
    const encrypted = encrypt(plaintext);
    const decrypted = decrypt(encrypted);
    expect(decrypted).toBe(plaintext);
  });

  test('decrypt handles special characters', () => {
    const plaintext = 'p@ssw0rd!#$%^&*()_+[]{}|;:,.<>?';
    const encrypted = encrypt(plaintext);
    const decrypted = decrypt(encrypted);
    expect(decrypted).toBe(plaintext);
  });

  test('decrypt handles unicode characters', () => {
    const plaintext = 'пароль密码🔐';
    const encrypted = encrypt(plaintext);
    const decrypted = decrypt(encrypted);
    expect(decrypted).toBe(plaintext);
  });

  test('decrypt throws on tampered ciphertext', () => {
    const plaintext = 'original data';
    const encrypted = encrypt(plaintext);
    const [iv, tag, ciphertext] = encrypted.split(':');
    const tamperedCiphertext = [iv, tag, Buffer.from('tampered').toString('base64')].join(':');
    expect(() => decrypt(tamperedCiphertext)).toThrow();
  });

  test('decrypt throws on tampered auth tag', () => {
    const plaintext = 'original data';
    const encrypted = encrypt(plaintext);
    const [iv, tag, ciphertext] = encrypted.split(':');
    const tamperedAuthTag = [iv, Buffer.from('tampered').toString('base64'), ciphertext].join(':');
    expect(() => decrypt(tamperedAuthTag)).toThrow();
  });

  test('encrypt/decrypt round trip with empty string', () => {
    const plaintext = '';
    const encrypted = encrypt(plaintext);
    const decrypted = decrypt(encrypted);
    expect(decrypted).toBe(plaintext);
  });

  test('encrypt/decrypt round trip with large data', () => {
    const plaintext = 'x'.repeat(10000);
    const encrypted = encrypt(plaintext);
    const decrypted = decrypt(encrypted);
    expect(decrypted).toBe(plaintext);
  });
});

describe('Security - Encryption Key Fingerprint', () => {
  test('getEncryptionKeyFingerprint returns consistent hash', () => {
    const fingerprint1 = getEncryptionKeyFingerprint();
    const fingerprint2 = getEncryptionKeyFingerprint();
    expect(fingerprint1).toBe(fingerprint2);
  });

  test('getEncryptionKeyFingerprint returns hex string', () => {
    const fingerprint = getEncryptionKeyFingerprint();
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/i);
  });
});
