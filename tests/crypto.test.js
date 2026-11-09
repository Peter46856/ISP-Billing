'use strict';

const { encryptSecret, decryptSecret } = require('../utils/crypto');

describe('encryptSecret / decryptSecret', () => {
    test('round-trips a plaintext value correctly', () => {
        const plaintext = 'XY98ZQ';
        const encrypted = encryptSecret(plaintext);
        expect(encrypted).not.toBe(plaintext);
        expect(decryptSecret(encrypted)).toBe(plaintext);
    });

    test('produces a different ciphertext each time (random IV)', () => {
        const plaintext = 'AB12CD';
        const first = encryptSecret(plaintext);
        const second = encryptSecret(plaintext);
        expect(first).not.toBe(second);
        expect(decryptSecret(first)).toBe(plaintext);
        expect(decryptSecret(second)).toBe(plaintext);
    });

    test('output format is iv:authTag:ciphertext', () => {
        const encrypted = encryptSecret('test');
        const parts = encrypted.split(':');
        expect(parts).toHaveLength(3);
    });

    test('throws when decrypting a tampered ciphertext', () => {
        const encrypted = encryptSecret('secret-value');
        const parts = encrypted.split(':');
        // Flip a character in the ciphertext portion to simulate tampering.
        const tamperedCiphertext = parts[2].slice(0, -2) + (parts[2].slice(-2) === '00' ? '11' : '00');
        const tampered = `${parts[0]}:${parts[1]}:${tamperedCiphertext}`;
        expect(() => decryptSecret(tampered)).toThrow();
    });

    test('throws on malformed stored value', () => {
        expect(() => decryptSecret('not-a-valid-format')).toThrow();
        expect(() => decryptSecret('')).toThrow();
    });

    test('throws when encrypting undefined/null', () => {
        expect(() => encryptSecret(undefined)).toThrow();
        expect(() => encryptSecret(null)).toThrow();
    });
});
