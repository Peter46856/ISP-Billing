'use strict';

const { normalizeKenyanPhone } = require('../utils/phoneNormalizer');

describe('normalizeKenyanPhone', () => {
    test('normalizes 07XXXXXXXX format', () => {
        expect(normalizeKenyanPhone('0712345678')).toBe('254712345678');
    });

    test('normalizes 01XXXXXXXX format', () => {
        expect(normalizeKenyanPhone('0112345678')).toBe('254112345678');
    });

    test('normalizes 7XXXXXXXX (no leading zero) format', () => {
        expect(normalizeKenyanPhone('712345678')).toBe('254712345678');
    });

    test('accepts already-normalized 2547XXXXXXXX format', () => {
        expect(normalizeKenyanPhone('254712345678')).toBe('254712345678');
    });

    test('strips a leading +', () => {
        expect(normalizeKenyanPhone('+254712345678')).toBe('254712345678');
    });

    test('strips whitespace and dashes', () => {
        expect(normalizeKenyanPhone('0712-345-678')).toBe('254712345678');
        expect(normalizeKenyanPhone('0712 345 678')).toBe('254712345678');
    });

    test('throws on invalid phone number', () => {
        expect(() => normalizeKenyanPhone('12345')).toThrow();
    });

    test('throws on missing phone number', () => {
        expect(() => normalizeKenyanPhone(undefined)).toThrow();
        expect(() => normalizeKenyanPhone(null)).toThrow();
    });

    test('throws on non-Kenyan number', () => {
        expect(() => normalizeKenyanPhone('14155552671')).toThrow();
    });
});
