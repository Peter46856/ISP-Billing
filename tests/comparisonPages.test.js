'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

function buildApp() {
    const app = express();
    app.use(express.static(PUBLIC_DIR));
    return app;
}

const app = buildApp();

const PAGES = [
    {
        url: '/vs/splynx/',
        name: 'Splynx',
        canonical: 'https://webcom.website/vs/splynx/',
        reviewed: '16 November 2026',
        banned: [
            [/Splynx[^.<]{0,120}\bSTK\b/i, 'claims Splynx supports STK Push'],
            [/Splynx[^.<]{0,20}supports? (a )?Till/i, 'claims Splynx supports Till numbers'],
            [/Splynx[^.<]{0,60}(has no|does not have) M-Pesa/i, 'claims Splynx has no M-Pesa'],
            [/Splynx[^.<]{0,60}(\$0\.55|flat rate)/i, 'misstates the banded licence'],
        ],
    },
    {
        url: '/vs/sonar/',
        name: 'Sonar',
        canonical: 'https://webcom.website/vs/sonar/',
        reviewed: '15 November 2026',
        banned: [
            [/Sonar[^.<]{0,80}(cannot|can't|can not|does not support|has no)[^.<]{0,40}M-Pesa/i, 'claims Sonar cannot do M-Pesa'],
            [/Sonar[^.<]{0,80}US-only/i, 'claims Sonar is US-only'],
            [/Sonar[^.<]{0,60}no hotspot support/i, 'claims Sonar has no hotspot support'],
        ],
    },
    {
        url: '/vs/powercode/',
        name: 'Powercode',
        canonical: 'https://webcom.website/vs/powercode/',
        reviewed: '15 November 2026',
        banned: [
            [/Powercode[^.<]{0,60}\$\s?\d/i, 'quotes a Powercode price'],
            [/Powercode[^.<]{0,80}(cannot|does not support)[^.<]{0,40}(M-Pesa|TR-069|hotspot)/i, 'states undocumented absence'],
            [/Powercode[^.<]{0,40}Windows-only/i, 'calls Powercode Windows-only'],
        ],
    },
    {
        url: '/vs/mikrotik-user-manager/',
        name: 'MikroTik User Manager',
        canonical: 'https://webcom.website/vs/mikrotik-user-manager/',
        reviewed: '16 November 2026',
        banned: [
            [/User Manager[^.<]{0,80}supports?[^.<]{0,40}(TR-069|ACS)/i, 'claims User Manager supports TR-069'],
            [/User Manager[^.<]{0,40}unlimited users/i, 'claims unlimited users'],
            [/User Manager[^.<]{0,40}(supports?|has)[^.<]{0,20}M-Pesa/i, 'claims User Manager supports M-Pesa'],
        ],
    },
    {
        url: '/vs/visp/',
        name: 'VISP',
        canonical: 'https://webcom.website/vs/visp/',
        reviewed: '16 November 2026',
        banned: [
            [/VISP[^.<]{0,60}US-only/i, 'claims VISP is US-only'],
            [/VISP[^.<]{0,80}(does not have|has no) hotspot/i, 'claims VISP lacks hotspot support'],
            [/VISP[^.<]{0,80}100% uptime SLA/i, 'turns a marketing claim into an SLA'],
        ],
    },
];

async function fetchPage(url) {
    const response = await request(app).get(url);
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/text\/html/);
    return response.text;
}

function parseJsonLd(html) {
    const match = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    expect(match).not.toBeNull();
    return JSON.parse(match[1]);
}

describe('comparison pages', () => {
    test('the hub is served and links every comparison', async () => {
        const html = await fetchPage('/vs/');
        expect(html).toContain('<title>WebCom vs the alternatives | ISP Billing System</title>');
        expect(html).toContain('<link rel="canonical" href="https://webcom.website/vs/">');
        for (const page of PAGES) {
            expect(html).toContain(`href="${page.url}"`);
        }
        expect(html).toContain('mailto:webcom146@gmail.com');
        expect(html).toContain('https://wa.me/254718279984');
        expect(html).toContain('Sources reviewed 15-16 November 2026');
        expect(html).not.toContain('http://');
    });

    test.each(PAGES)('$name page carries the required metadata and sources', async page => {
        const html = await fetchPage(page.url);

        expect(html).toContain(`<title>WebCom vs ${page.name} | ISP Billing System</title>`);
        expect(html).toContain(`<link rel="canonical" href="${page.canonical}">`);
        expect(html).toContain(`<meta property="og:url" content="${page.canonical}">`);
        expect(html).toContain('<meta property="og:image" content="https://webcom.website/brand/webcom-og.png">');
        expect(html).toContain(`<h1>WebCom <span class="versus">vs</span> ${page.name}</h1>`);

        const description = html.match(/<meta name="description" content="([^"]+)">/);
        expect(description).not.toBeNull();
        expect(description[1].length).toBeGreaterThanOrEqual(50);
        expect(description[1].length).toBeLessThanOrEqual(200);

        expect(html).toContain(page.reviewed);
        expect(html).toContain('id="sources"');
        expect(html).toMatch(/All pages accessed \d{1,2} November 2026|All pages accessed 15 November 2026/);
        expect(html).toContain('class="legend"');
        expect(html).toContain('Not listed');
        expect(html).toContain('id="walkthrough"');
        expect(html).toContain('mailto:webcom146@gmail.com');
        expect(html).toContain('https://wa.me/254718279984');
        expect(html).toContain('quoted per deployment and configured in the platform console');
        expect(html).toContain('href="/vs/"');

        const jsonLd = parseJsonLd(html);
        expect(jsonLd['@context']).toBe('https://schema.org');
        expect(jsonLd.dateModified).toBe('2026-11-16');
        expect(jsonLd.breadcrumb['@type']).toBe('BreadcrumbList');
        expect(jsonLd.breadcrumb.itemListElement).toHaveLength(2);

        const sourceCount = (html.match(/<li><a href="https:\/\//g) || []).length;
        expect(sourceCount).toBeGreaterThanOrEqual(5);

        expect(html).not.toContain('http://');
        const externalLinks = html.match(/<a href="https:\/\/[^>]+>/g) || [];
        expect(externalLinks.length).toBeGreaterThan(0);
        for (const link of externalLinks) {
            expect(link).toMatch(/rel="noopener noreferrer"/);
        }
    });

    test.each(PAGES)('$name page never states an unsupported claim', async page => {
        const html = await fetchPage(page.url);
        for (const [pattern, reason] of page.banned) {
            expect(html).not.toMatch(pattern);
            if (pattern.test(html)) throw new Error(reason);
        }
    });

    test.each(PAGES)('$name table is complete and mobile-labelled', async page => {
        const html = await fetchPage(page.url);
        const rows = html.match(/<tr>\s*<th scope="row">/g) || [];
        expect(rows.length).toBeGreaterThanOrEqual(8);
        const cells = html.match(/<td data-label="[^"]+"[^>]*>/g) || [];
        expect(cells.length).toBe(rows.length * 2);
    });

    test.each(PAGES)('$name pricing block publishes no WebCom rate', async page => {
        const html = await fetchPage(page.url);
        const marker = 'class="price-card ours"';
        const start = html.indexOf(marker);
        expect(start).toBeGreaterThan(-1);
        const end = html.indexOf('</div>', start);
        expect(end).toBeGreaterThan(start);
        const block = html.slice(start, end);
        expect(block).not.toContain('$');
        expect(block).not.toMatch(/KES\s?\d/);
        expect(block).toContain('Quoted per deployment');
    });

    test('only documented absences use "does not support"', async () => {
        const splynx = await fetchPage('/vs/splynx/');
        expect((splynx.match(/does not support/gi) || []).length).toBe(1);
        expect(splynx).toContain('does not support a Till Number');

        for (const page of PAGES.filter(entry => entry.name !== 'Splynx')) {
            const html = await fetchPage(page.url);
            expect(html).not.toMatch(/does not support/i);
        }
    });

    test('unknown comparison routes return 404', async () => {
        const response = await request(app).get('/vs/not-a-vendor/');
        expect(response.status).toBe(404);
    });

    test('the OG image exists as a raster at the declared size', async () => {
        const file = path.join(PUBLIC_DIR, 'brand', 'webcom-og.png');
        expect(fs.existsSync(file)).toBe(true);
        const bytes = fs.statSync(file).size;
        expect(bytes).toBeGreaterThan(20000);
        expect(bytes).toBeLessThan(2 * 1024 * 1024);
        const header = fs.readFileSync(file).subarray(0, 24);
        expect(header.subarray(1, 4).toString('ascii')).toBe('PNG');
        expect(header.readUInt32BE(16)).toBe(1200);
        expect(header.readUInt32BE(20)).toBe(630);
    });
});
