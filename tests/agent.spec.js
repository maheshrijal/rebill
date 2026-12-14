// @ts-check
import { test, expect } from '@playwright/test';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const fs = require('fs');
const pdfParse = require('pdf-parse/lib/pdf-parse.js');

/**
 * Agent interface tests: window.rebill, WebMCP tools, prefill links,
 * and the inline validation messages that replaced alert().
 */

const invoiceInput = {
    seller: { name: 'Agent Seller Co', address: '1 Main St\nPune 411001', email: 'billing@seller.example' },
    billTo: { name: 'Globex & Sons', address: '22 Market Rd\nMumbai 400001' },
    invoice: { number: 'AG-007', date: '2026-12-14', dueDate: '2026-12-28', notes: 'Thanks!', instructions: 'Pay by transfer' },
    currency: 'usd',
    items: [
        { description: 'Website design', quantity: 1, unitPrice: 4500 },
        { description: 'Hosting (months)', quantity: 12, unitPrice: '50' }
    ],
    taxRate: 10,
    discount: 100
};

async function freshPage(page) {
    await page.goto('/');
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await page.waitForFunction(() => window.rebill);
}

test.describe('window.rebill API', () => {
    test.beforeEach(async ({ page }) => {
        await freshPage(page);
    });

    test('generate fills the form, calculates totals and shows the preview', async ({ page }) => {
        const result = await page.evaluate((input) => window.rebill.generate(input), invoiceInput);

        expect(result.ok).toBe(true);
        expect(result.summary.number).toBe('AG-007');
        expect(result.summary.currency).toBe('USD');
        expect(result.summary.subtotal).toBe(5100);
        expect(result.summary.taxAmount).toBe(510);
        expect(result.summary.total).toBe(5510);
        expect(result.summary.pdfFilename).toBe('Invoice-AG-007.pdf');

        await expect(page.locator('#invoice')).toBeVisible();
        await expect(page.locator('#sellerName')).toHaveValue('Agent Seller Co');
        await expect(page.locator('.item-row')).toHaveCount(2);
        await expect(page.locator('#displayBalanceDue')).toContainText('5,510.00');

        // Saved to history like a manual generate
        const history = await page.evaluate(() => JSON.parse(localStorage.getItem('invoice.history') || '[]'));
        expect(history[0].number).toBe('AG-007');
    });

    test('generate reports missing fields instead of opening a dialog', async ({ page }) => {
        let dialogOpened = false;
        page.on('dialog', async (dialog) => {
            dialogOpened = true;
            await dialog.dismiss();
        });

        const result = await page.evaluate(() => window.rebill.generate({
            billTo: { name: 'Only a customer' },
            items: [{ description: 'Thing', quantity: 1, unitPrice: 1 }]
        }));

        expect(result.ok).toBe(false);
        const paths = result.errors.map((error) => error.path);
        expect(paths).toEqual(expect.arrayContaining(['seller.name', 'seller.address', 'billTo.address']));
        expect(paths).not.toContain('billTo.name');
        expect(dialogOpened).toBe(false);
        await expect(page.locator('#formStatus')).toBeVisible();
        await expect(page.locator('#sellerName')).toHaveAttribute('aria-invalid', 'true');
    });

    test('rejects malformed input without changing the form', async ({ page }) => {
        await page.fill('#sellerName', 'Keep Me');
        const result = await page.evaluate(() => window.rebill.fill({
            currency: 'dollars',
            invoice: { date: '14/12/2026' },
            items: [{ description: 'x', quantity: -1, unitPrice: 'abc' }]
        }));

        expect(result.ok).toBe(false);
        expect(result.applied).toBe(false);
        expect(result.errors.map((error) => error.path)).toEqual(
            expect.arrayContaining(['currency', 'invoice.date', 'items[0].quantity', 'items[0].unitPrice'])
        );
        await expect(page.locator('#sellerName')).toHaveValue('Keep Me');
    });

    test('merge mode keeps saved seller details', async ({ page }) => {
        await page.evaluate((input) => window.rebill.generate(input), invoiceInput);

        const result = await page.evaluate(() => window.rebill.generate({
            billTo: { name: 'Second Customer', address: 'Somewhere' },
            items: [{ description: 'Consulting', quantity: 2, unitPrice: 100 }]
        }, { mode: 'merge' }));

        expect(result.ok).toBe(true);
        expect(result.summary.seller).toBe('Agent Seller Co');
        expect(result.summary.customer).toBe('Second Customer');
        await expect(page.locator('#billToEmail')).toHaveValue('');
        await expect(page.locator('.item-row')).toHaveCount(1);
    });

    test('replace mode starts blank and suggests the next invoice number', async ({ page }) => {
        await page.evaluate((input) => window.rebill.generate(input), invoiceInput);

        const result = await page.evaluate(() => window.rebill.fill({
            billTo: { name: 'New Customer' }
        }));

        expect(result.ok).toBe(true);
        expect(result.summary.number).toBe('AG-008');
        await expect(page.locator('#sellerName')).toHaveValue('');
        expect(result.missing.map((error) => error.path)).toContain('seller.name');
    });

    test('getInvoice returns the form in input shape', async ({ page }) => {
        await page.evaluate((input) => window.rebill.fill(input), invoiceInput);
        const { invoice, summary } = await page.evaluate(() => window.rebill.getInvoice());

        expect(invoice.seller.name).toBe('Agent Seller Co');
        expect(invoice.currency).toBe('USD');
        expect(invoice.items).toHaveLength(2);
        expect(invoice.items[1]).toEqual({ description: 'Hosting (months)', quantity: 12, unitPrice: 50 });
        expect(summary.total).toBe(5510);
    });

    test('validate checks input without changing the page', async ({ page }) => {
        const good = await page.evaluate((input) => window.rebill.validate(input), invoiceInput);
        expect(good.ok).toBe(true);

        const bad = await page.evaluate(() => window.rebill.validate({ items: [] }));
        expect(bad.ok).toBe(false);
        await expect(page.locator('#invoice')).toBeHidden();
    });

    test('getPdf returns a PDF with the invoice contents', async ({ page }) => {
        await page.evaluate((input) => window.rebill.generate(input), invoiceInput);
        const pdf = await page.evaluate(() => window.rebill.getPdf());

        expect(pdf.ok).toBe(true);
        expect(pdf.filename).toBe('Invoice-AG-007.pdf');
        const buffer = Buffer.from(pdf.base64, 'base64');
        expect(buffer.subarray(0, 5).toString()).toBe('%PDF-');
        const { text } = await pdfParse(buffer);
        expect(text).toContain('Agent Seller Co');
        expect(text).toContain('Globex & Sons');
        expect(text).toContain('5,510.00');
    });

    test('downloadPdf saves the file', async ({ page }) => {
        await page.evaluate((input) => window.rebill.generate(input), invoiceInput);
        const [download] = await Promise.all([
            page.waitForEvent('download'),
            page.evaluate(() => window.rebill.downloadPdf())
        ]);
        expect(download.suggestedFilename()).toBe('Invoice-AG-007.pdf');
    });

    test('reset clears the form without a dialog', async ({ page }) => {
        await page.evaluate((input) => window.rebill.generate(input), invoiceInput);
        await page.evaluate(() => window.rebill.reset());
        await expect(page.locator('#sellerName')).toHaveValue('');
        await expect(page.locator('#invoice')).toBeHidden();
    });
});

test.describe('WebMCP tools', () => {
    test.beforeEach(async ({ page }) => {
        // Stand in for a browser that implements WebMCP
        await page.addInitScript(() => {
            window.__tools = {};
            Object.defineProperty(document, 'modelContext', {
                value: {
                    registerTool(tool, options) {
                        window.__tools[tool.name] = { tool, options };
                    }
                }
            });
        });
        await freshPage(page);
        await page.waitForFunction(() => Object.keys(window.__tools).length === 4);
    });

    test('registers the tools with schemas', async ({ page }) => {
        const tools = await page.evaluate(() => Object.values(window.__tools).map(({ tool, options }) => ({
            name: tool.name,
            description: tool.description,
            schemaType: tool.inputSchema.type,
            hasSignal: options && options.signal instanceof AbortSignal
        })));
        expect(tools.map((tool) => tool.name).sort()).toEqual(
            ['download_invoice_pdf', 'fill_invoice', 'generate_invoice', 'get_invoice']
        );
        tools.forEach((tool) => {
            expect(tool.description.length).toBeGreaterThan(20);
            expect(tool.schemaType).toBe('object');
            expect(tool.hasSignal).toBe(true);
        });
    });

    test('generate_invoice and download_invoice_pdf work end to end', async ({ page }) => {
        const generated = await page.evaluate(async (input) => {
            const result = await window.__tools.generate_invoice.tool.execute(input);
            return JSON.parse(result.content[0].text);
        }, invoiceInput);
        expect(generated.ok).toBe(true);
        expect(generated.summary.total).toBe(5510);
        await expect(page.locator('#invoice')).toBeVisible();

        const [download, pdf] = await Promise.all([
            page.waitForEvent('download'),
            page.evaluate(async () => {
                const result = await window.__tools.download_invoice_pdf.tool.execute({ include_base64: true });
                return result.structuredContent;
            })
        ]);
        expect(download.suggestedFilename()).toBe('Invoice-AG-007.pdf');
        expect(pdf.ok).toBe(true);
        expect(Buffer.from(pdf.base64, 'base64').subarray(0, 5).toString()).toBe('%PDF-');
    });

    test('tool errors are returned, not thrown', async ({ page }) => {
        const result = await page.evaluate(async () => {
            const output = await window.__tools.generate_invoice.tool.execute({});
            return { isError: output.isError, body: JSON.parse(output.content[0].text) };
        });
        expect(result.isError).toBe(true);
        expect(result.body.ok).toBe(false);
        expect(result.body.errors.length).toBeGreaterThan(0);
    });

    test('get_invoice reads the current form', async ({ page }) => {
        await page.fill('#sellerName', 'Typed By Hand');
        const result = await page.evaluate(async () => {
            const output = await window.__tools.get_invoice.tool.execute({});
            return output.structuredContent;
        });
        expect(result.invoice.seller.name).toBe('Typed By Hand');
    });
});

test.describe('WebMCP fallbacks', () => {
    test('uses navigator.modelContext.provideContext when that is all there is', async ({ page }) => {
        await page.addInitScript(() => {
            Object.defineProperty(navigator, 'modelContext', {
                value: { provideContext(context) { window.__provided = context.tools.map((tool) => tool.name); } }
            });
        });
        await page.goto('/');
        await page.waitForFunction(() => window.__provided);
        const names = await page.evaluate(() => window.__provided);
        expect(names).toContain('generate_invoice');
    });

    test('page still works when registration throws', async ({ page }) => {
        await page.addInitScript(() => {
            Object.defineProperty(document, 'modelContext', {
                value: { registerTool() { throw new Error('not allowed'); } }
            });
        });
        await page.goto('/');
        await page.waitForFunction(() => window.rebill);
        await expect(page.locator('#billForm')).toBeVisible();
    });
});

test.describe('Prefill links', () => {
    test.beforeEach(async ({ page }) => {
        await page.goto('/');
        await page.evaluate(() => localStorage.clear());
    });

    test('#invoice= fills the form and removes the data from the URL', async ({ page }) => {
        await page.goto('/#invoice=' + encodeURIComponent(JSON.stringify(invoiceInput)));
        await expect(page.locator('#sellerName')).toHaveValue('Agent Seller Co');
        await expect(page.locator('#billToName')).toHaveValue('Globex & Sons');
        await expect(page.locator('#invoice')).toBeHidden();
        await expect(page.locator('#formStatus')).toContainText('loaded from link');
        expect(new URL(page.url()).hash).toBe('');
    });

    test('generate=1 also generates the invoice', async ({ page }) => {
        await page.goto('/#generate=1&invoice=' + encodeURIComponent(JSON.stringify(invoiceInput)));
        await expect(page.locator('#invoice')).toBeVisible();
        await expect(page.locator('#displayInvoiceNumber')).toHaveText('AG-007');
        await expect(page.locator('#downloadBtn')).toBeVisible();
    });

    test('base64url and unencoded JSON both work', async ({ page }) => {
        const base64 = Buffer.from(JSON.stringify(invoiceInput)).toString('base64url');
        await page.goto('/#invoice=' + base64);
        await expect(page.locator('#sellerName')).toHaveValue('Agent Seller Co');

        await page.goto('/#invoice=' + JSON.stringify({ seller: { name: '10% Off Co' } }));
        await expect(page.locator('#sellerName')).toHaveValue('10% Off Co');
    });

    test('a link opened in the same tab is applied (hashchange)', async ({ page }) => {
        await page.reload();
        await page.waitForFunction(() => window.rebill);
        await page.evaluate((input) => {
            window.location.hash = 'invoice=' + encodeURIComponent(JSON.stringify(input));
        }, invoiceInput);
        await expect(page.locator('#sellerName')).toHaveValue('Agent Seller Co');
    });

    test('a replaced draft can be restored', async ({ page }) => {
        await page.reload();
        await page.fill('#sellerName', 'My Own Business');
        await page.fill('#billToName', 'My Customer');

        await page.goto('/#invoice=' + encodeURIComponent(JSON.stringify(invoiceInput)));
        await expect(page.locator('#sellerName')).toHaveValue('Agent Seller Co');

        await page.getByRole('button', { name: 'Restore previous draft' }).click();
        await expect(page.locator('#sellerName')).toHaveValue('My Own Business');
        await expect(page.locator('#billToName')).toHaveValue('My Customer');
    });

    test('a bad link shows an error and leaves the form alone', async ({ page }) => {
        await page.reload();
        await page.fill('#sellerName', 'Untouched');
        await page.goto('/#invoice=not-json-at-all!');
        await expect(page.locator('#formStatus')).toContainText('could not be read');
        await expect(page.locator('#sellerName')).toHaveValue('Untouched');
    });
});

test.describe('Agent-readable page', () => {
    test('line item fields have numbered accessible names', async ({ page }) => {
        await freshPage(page);
        await page.click('#addItemBtn');
        await expect(page.getByRole('textbox', { name: 'Item 2 description' })).toBeVisible();
        await expect(page.getByRole('spinbutton', { name: 'Item 2 unit price' })).toBeVisible();

        await page.getByRole('button', { name: 'Remove item 1' }).click();
        await expect(page.getByRole('textbox', { name: 'Item 1 description' })).toBeVisible();
        await expect(page.getByRole('textbox', { name: 'Item 2 description' })).toHaveCount(0);
    });

    test('llms.txt and the schema are served, and the schema matches the code', async ({ page, request }) => {
        const llms = await request.get('/llms.txt');
        expect(llms.ok()).toBe(true);
        expect(await llms.text()).toContain('window.rebill');

        const served = await (await request.get('/schema/invoice-input.v1.json')).json();
        await freshPage(page);
        const fromCode = await page.evaluate(() => window.rebill.getSchema());
        expect(served).toEqual(fromCode);
    });

    test('schema file is valid JSON on disk', () => {
        const schema = JSON.parse(fs.readFileSync('schema/invoice-input.v1.json', 'utf8'));
        expect(schema.properties.items.type).toBe('array');
    });
});
