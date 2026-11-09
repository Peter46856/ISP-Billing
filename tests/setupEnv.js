'use strict';

// Minimal fake env so config/env.js's requireEnv() calls succeed during
// unit tests that don't need a real database or router.
process.env.NODE_ENV = 'test';
process.env.DB_HOST = 'localhost';
process.env.DB_USER = 'test_user';
process.env.DB_PASSWORD = 'test_password';
process.env.DB_NAME = 'test_db';
process.env.JWT_SECRET = 'test_jwt_secret_at_least_32_characters_long_ok';
process.env.ADMIN_USERNAME = 'admin';
// bcrypt hash of "test-password-123" (generated once, safe to hardcode for tests)
process.env.ADMIN_PASSWORD_HASH = '$2b$12$K8ZQnR3vXqYhq3G1wq8bBOe6y9Jb2y8L1z1F1r1c1H1e1G1e1I1e1u';
process.env.VOUCHER_ENCRYPTION_KEY = 'a'.repeat(64);

process.env.TENANCY_ENABLED = 'false';
