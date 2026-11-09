'use strict';

/**
 * utils/crypto.js
 *
 * Application-layer AES-256-GCM encryption for any secret that must be
 * stored at rest but later retrieved in plaintext (voucher passwords for
 * MikroTik provisioning, gateway API secrets). This is NOT for user
 * account passwords requiring one-way hashing — see auth.js/bcrypt for
 * that (admin login).
 *
 * Why not hash the voucher password like a normal user password?
 * Hotspot vouchers must be pushed to MikroTik in plaintext (RouterOS
 * hashes them internally) and shown once to the paying customer. A
 * one-way hash would make both of those impossible. Encryption (not
 * hashing) is the correct primitive here: it keeps the value out of
 * plaintext in the database and in backups, while remaining recoverable
 * by the application that holds the key.
 *
 * Ciphertext format stored in the DB: "iv_hex:authTag_hex:ciphertext_hex"
 */

const crypto = require('crypto');
const config = require('../config/env');

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH_BYTES = 12; // recommended IV length for GCM

function getKeyBuffer() {
    const hexKey = config.security.voucherEncryptionKey;
    const keyBuffer = Buffer.from(hexKey, 'hex');
    if (keyBuffer.length !== 32) {
        throw new Error(
            `[CRYPTO] VOUCHER_ENCRYPTION_KEY must decode to exactly 32 bytes (64 hex chars) for AES-256. ` +
            `Got ${keyBuffer.length} bytes. Generate with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
        );
    }
    return keyBuffer;
}

/**
 * Encrypts a plaintext string for storage.
 * @param {string} plaintext
 * @returns {string} "iv:authTag:ciphertext" all hex-encoded
 */
function encryptSecret(plaintext) {
    if (plaintext === undefined || plaintext === null) {
        throw new Error('[CRYPTO] Cannot encrypt undefined/null value.');
    }

    const key = getKeyBuffer();
    const iv = crypto.randomBytes(IV_LENGTH_BYTES);
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

    const ciphertext = Buffer.concat([
        cipher.update(String(plaintext), 'utf8'),
        cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();

    return `${iv.toString('hex')}:${authTag.toString('hex')}:${ciphertext.toString('hex')}`;
}

/**
 * Decrypts a value produced by encryptSecret.
 * @param {string} storedValue - "iv:authTag:ciphertext" hex-encoded
 * @returns {string} the original plaintext
 */
function decryptSecret(storedValue) {
    if (!storedValue || typeof storedValue !== 'string') {
        throw new Error('[CRYPTO] Cannot decrypt an empty/invalid stored value.');
    }

    const parts = storedValue.split(':');
    if (parts.length !== 3) {
        throw new Error('[CRYPTO] Stored value is not in the expected "iv:authTag:ciphertext" format.');
    }

    const [ivHex, authTagHex, ciphertextHex] = parts;
    const key = getKeyBuffer();
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');
    const ciphertext = Buffer.from(ciphertextHex, 'hex');

    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);

    const plaintext = Buffer.concat([
        decipher.update(ciphertext),
        decipher.final(),
    ]);

    return plaintext.toString('utf8');
}

module.exports = { encryptSecret, decryptSecret };
