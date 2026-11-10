'use strict';

module.exports = {
    testEnvironment: 'node',
    testMatch: ['**/tests/**/*.test.js'],
    setupFiles: ['<rootDir>/tests/setupEnv.js'],
    verbose: true,
    collectCoverageFrom: [
        'config/**/*.js',
        'controllers/**/*.js',
        'db/**/*.js',
        'middleware/**/*.js',
        'services/**/*.js',
        'utils/**/*.js',
        'workers/**/*.js',
        '!**/node_modules/**',
    ],
    coverageDirectory: 'coverage',
    coverageReporters: ['text-summary', 'lcov'],
    coverageThreshold: {
        global: {
            statements: 50,
            branches: 45,
            functions: 48,
            lines: 54,
        },
    },
};
