/**
 * Agent Interface Module
 *
 * Lets AI agents (and scripts) fill in and generate invoices without driving
 * the form field by field. Three ways in, all of them client-side:
 *
 *  1. WebMCP tools, registered with document.modelContext (or the older
 *     navigator.modelContext) when the browser offers it.
 *  2. A JavaScript API on window.rebill, for agents that can run scripts in
 *     the page (Playwright, Puppeteer, browser extensions).
 *  3. A prefill link: /#invoice=<url-encoded JSON>. It only fills the form. The fragment
 *     never reaches the server, so the data still stays in the browser.
 *
 * The input shape is described by INVOICE_INPUT_SCHEMA, which is published
 * at /schema/invoice-input.v1.json and documented in /llms.txt.
 */

import { getDataFromForm, getValidationErrors } from './form.js';
import { calculateTotals } from './calculations.js';
import { formatCurrency } from './formatters.js';
import { getPdfBase64, getPdfFilename, savePdf } from './pdf.js';

export const AGENT_API_VERSION = 1;
export const SCHEMA_URL = '/schema/invoice-input.v1.json';

const partySchema = (who) => ({
    type: 'object',
    description: `The ${who}.`,
    properties: {
        name: { type: 'string', description: `${who === 'seller' ? 'Business' : 'Customer or company'} name. Required to generate.` },
        address: { type: 'string', description: 'Postal address. Use \\n for line breaks. Required to generate.' },
        email: { type: 'string', description: 'Email address (optional).' },
        phone: { type: 'string', description: 'Phone number (optional).' }
    },
    additionalProperties: false
});

/**
 * JSON Schema for the invoice input accepted by every agent entry point.
 * Keep in sync with /schema/invoice-input.v1.json (a test checks this).
 */
export const INVOICE_INPUT_SCHEMA = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://rebill.mrjl.dev/schema/invoice-input.v1.json',
    title: 'Rebill invoice input',
    description: 'An invoice to fill in. Totals are always calculated by Rebill: send line items, tax rate and discount, never totals.',
    type: 'object',
    properties: {
        seller: partySchema('seller'),
        billTo: partySchema('customer being billed'),
        invoice: {
            type: 'object',
            description: 'Invoice details.',
            properties: {
                number: { type: 'string', description: 'Invoice number. If omitted, the number after the last generated invoice is used (INV-009 becomes INV-010).' },
                date: { type: 'string', format: 'date', description: 'Invoice date as YYYY-MM-DD. Defaults to today.' },
                dueDate: { type: 'string', description: 'Due date as YYYY-MM-DD, or empty for none.' },
                title: { type: 'string', description: 'Heading printed on the invoice. Defaults to INVOICE.' },
                notes: { type: 'string', description: 'Short closing note, e.g. "Thank you for your business".' },
                instructions: { type: 'string', description: 'Payment instructions, bank details or terms. Use \\n for line breaks.' }
            },
            additionalProperties: false
        },
        currency: {
            type: 'string',
            pattern: '^[A-Za-z]{3}$',
            description: 'ISO 4217 currency code such as USD, EUR, GBP, INR. Defaults to INR.'
        },
        items: {
            type: 'array',
            description: 'Line items. At least one needs a description and a quantity above 0.',
            maxItems: 200,
            items: {
                type: 'object',
                properties: {
                    description: { type: 'string' },
                    quantity: { type: 'number', minimum: 0 },
                    unitPrice: { type: 'number', minimum: 0, description: 'Price of one unit, in the invoice currency, before tax.' }
                },
                required: ['description', 'quantity', 'unitPrice'],
                additionalProperties: false
            }
        },
        taxRate: { type: 'number', minimum: 0, description: 'Tax as a percentage of the subtotal, e.g. 18 for 18%. Defaults to 0.' },
        discount: { type: 'number', minimum: 0, description: 'Flat discount amount subtracted after tax, in the invoice currency. Defaults to 0.' }
    },
    additionalProperties: false
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// Limits that keep a huge link or tool call from freezing the page
export const MAX_ITEMS = 200;
export const MAX_TEXT_LENGTH = 5000;

/** Today's date in the user's time zone, as YYYY-MM-DD */
function todayIso() {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function isValidIsoDate(value) {
    if (!ISO_DATE.test(value)) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

function toStringOrUndefined(value) {
    if (value === undefined || value === null) return undefined;
    return String(value).slice(0, MAX_TEXT_LENGTH);
}

/**
 * Read a number an agent sent, accepting numeric strings such as "1,200.50".
 * @returns {number|undefined|null} number, undefined when absent, null when unreadable
 */
function readNumber(value) {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string') {
        const compact = value.replace(/[\s_]/g, '');
        // Plain (1234.5) or comma-grouped (1,234.50). Anything else, such as
        // the European 1.234,50, is refused rather than misread.
        if (!/^-?(\d*\.?\d+|\d{1,3}(,\d{3})+(\.\d+)?)$/.test(compact)) return null;
        return Number(compact.replace(/,/g, ''));
    }
    return null;
}

/**
 * Turn agent input into Rebill's internal invoice shape and check it.
 * Also accepts Rebill's own JSON export format (settings.currency,
 * totals.taxRate, totals.discount), so an exported file can be sent back.
 * @param {Object} input - Agent input (see INVOICE_INPUT_SCHEMA)
 * @returns {{data: Object, errors: Array}} Partial internal data and input errors
 */
export function normalizeInput(input) {
    const errors = [];
    const data = {};

    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { data, errors: [{ path: '', field: null, message: 'Invoice input must be a JSON object.' }] };
    }

    ['seller', 'billTo'].forEach((party) => {
        const source = input[party];
        if (source === undefined) return;
        if (!source || typeof source !== 'object') {
            errors.push({ path: party, field: null, message: `${party} must be an object.` });
            return;
        }
        data[party] = {};
        ['name', 'address', 'email', 'phone'].forEach((key) => {
            const value = toStringOrUndefined(source[key]);
            if (value !== undefined) data[party][key] = value;
        });
    });

    if (input.invoice !== undefined) {
        const source = input.invoice;
        if (!source || typeof source !== 'object') {
            errors.push({ path: 'invoice', field: null, message: 'invoice must be an object.' });
        } else {
            data.invoice = {};
            ['number', 'date', 'dueDate', 'title', 'notes', 'instructions'].forEach((key) => {
                const value = toStringOrUndefined(source[key]);
                if (value !== undefined) data.invoice[key] = value;
            });
            // Older exports used "terms" for payment instructions
            if (data.invoice.instructions === undefined && source.terms !== undefined) {
                data.invoice.instructions = String(source.terms);
            }
            if (data.invoice.number !== undefined) data.invoice.number = data.invoice.number.trim();
            if (data.invoice.date !== undefined && data.invoice.date !== '' && !isValidIsoDate(data.invoice.date)) {
                errors.push({ path: 'invoice.date', field: 'invoiceDate', message: 'invoice.date must be a real date written as YYYY-MM-DD.' });
            }
            if (data.invoice.dueDate && !isValidIsoDate(data.invoice.dueDate)) {
                errors.push({ path: 'invoice.dueDate', field: 'invoiceDueDate', message: 'invoice.dueDate must be a real date written as YYYY-MM-DD, or empty.' });
            }
        }
    }

    const currency = input.currency ?? input.settings?.currency;
    if (currency !== undefined) {
        const code = String(currency).trim().toUpperCase();
        if (!/^[A-Z]{3}$/.test(code)) {
            errors.push({ path: 'currency', field: 'currencyCode', message: 'currency must be a 3-letter ISO 4217 code such as USD, EUR or INR.' });
        } else {
            data.settings = { currency: code };
        }
    }

    if (input.items !== undefined) {
        if (!Array.isArray(input.items)) {
            errors.push({ path: 'items', field: null, message: 'items must be an array.' });
        } else if (input.items.length > MAX_ITEMS) {
            errors.push({ path: 'items', field: null, message: `An invoice can have at most ${MAX_ITEMS} line items.` });
        } else {
            data.items = input.items.map((item, index) => {
                if (!item || typeof item !== 'object' || Array.isArray(item)) {
                    errors.push({ path: `items[${index}]`, field: null, message: `items[${index}] must be an object with description, quantity and unitPrice.` });
                }
                const source = item && typeof item === 'object' ? item : {};
                const quantity = readNumber(source.quantity ?? source.qty);
                const unitPrice = readNumber(source.unitPrice ?? source.price);
                if (quantity === null || (quantity !== undefined && quantity < 0)) {
                    errors.push({ path: `items[${index}].quantity`, field: null, message: `items[${index}].quantity must be a number of 0 or more.` });
                }
                if (unitPrice === null || (unitPrice !== undefined && unitPrice < 0)) {
                    errors.push({ path: `items[${index}].unitPrice`, field: null, message: `items[${index}].unitPrice must be a number of 0 or more.` });
                }
                return {
                    description: String(source.description ?? '').trim().slice(0, MAX_TEXT_LENGTH),
                    quantity: quantity ?? 1,
                    unitPrice: unitPrice ?? 0
                };
            });
        }
    }

    const totals = {};
    const taxRate = readNumber(input.taxRate ?? input.totals?.taxRate);
    if (taxRate === null || (taxRate !== undefined && taxRate < 0)) {
        errors.push({ path: 'taxRate', field: 'taxRate', message: 'taxRate must be a percentage of 0 or more, e.g. 18.' });
    } else if (taxRate !== undefined) {
        totals.taxRate = taxRate;
    }
    const discount = readNumber(input.discount ?? input.totals?.discount);
    if (discount === null || (discount !== undefined && discount < 0)) {
        errors.push({ path: 'discount', field: 'discountAmount', message: 'discount must be an amount of 0 or more.' });
    } else if (discount !== undefined) {
        totals.discount = discount;
    }
    if (Object.keys(totals).length > 0) data.totals = totals;

    return { data, errors };
}

/**
 * A blank invoice with Rebill's defaults, used by "replace" mode.
 * @param {string} nextNumber - Invoice number to suggest
 */
function blankInvoice(nextNumber) {
    return {
        settings: { currency: 'INR', locale: 'en-IN' },
        seller: { name: '', address: '', email: '', phone: '' },
        billTo: { name: '', address: '', email: '', phone: '' },
        invoice: { title: 'INVOICE', date: todayIso(), dueDate: '', number: nextNumber, notes: '', instructions: '' },
        items: [],
        totals: { taxRate: 0, discount: 0 }
    };
}

/**
 * Combine normalized input with a base invoice.
 * Sections merge field by field; items replace the whole list.
 */
function combine(base, partial) {
    const result = JSON.parse(JSON.stringify(base));
    ['seller', 'billTo', 'invoice', 'settings', 'totals'].forEach((section) => {
        if (partial[section]) {
            result[section] = { ...(result[section] || {}), ...partial[section] };
        }
    });
    if (partial.items) result.items = partial.items.map((item) => ({ ...item }));
    return result;
}

/**
 * Summarize invoice data for an agent: the figures it should report back.
 */
export function summarize(data) {
    const currency = data.settings?.currency || 'INR';
    const locale = data.settings?.locale || 'en-IN';
    const items = (data.items || []).map((item) => ({
        description: item.description,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        total: item.quantity * item.unitPrice
    }));
    const totals = calculateTotals(items, data.totals?.taxRate || 0, data.totals?.discount || 0);
    return {
        number: data.invoice?.number || '',
        date: data.invoice?.date || '',
        dueDate: data.invoice?.dueDate || '',
        seller: data.seller?.name || '',
        customer: data.billTo?.name || '',
        currency,
        itemCount: items.filter((item) => item.description).length,
        subtotal: round2(totals.subtotal),
        taxRate: totals.taxRate,
        taxAmount: round2(totals.taxAmount),
        discount: round2(totals.discount),
        total: round2(totals.total),
        totalFormatted: formatCurrency(totals.total, currency, locale),
        pdfFilename: getPdfFilename(data)
    };
}

/**
 * Add "field is required" errors to input errors, skipping paths already reported.
 */
function withMissing(errors, combined) {
    const reported = new Set(errors.map((error) => error.path.replace(/\[.*$/, '')));
    const missing = getValidationErrors(combined).filter((error) => !reported.has(error.path));
    return [...errors, ...missing];
}

function round2(value) {
    return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Data an agent can read back: the current invoice in input shape.
 */
function toInputShape(data) {
    return {
        seller: { ...data.seller },
        billTo: { ...data.billTo },
        invoice: {
            number: data.invoice.number,
            date: data.invoice.date,
            dueDate: data.invoice.dueDate,
            title: data.invoice.title,
            notes: data.invoice.notes,
            instructions: data.invoice.instructions
        },
        currency: data.settings.currency,
        items: data.items.map(({ description, quantity, unitPrice }) => ({ description, quantity, unitPrice })),
        taxRate: data.totals.taxRate,
        discount: data.totals.discount
    };
}

/**
 * Build the agent API on top of the app's own actions.
 * @param {Object} app - Actions provided by main.js
 * @param {Function} app.applyData - Put full invoice data into the form
 * @param {Function} app.generate - Validate, render, save to history; returns {ok, errors, data}
 * @param {Function} app.reset - Clear the form without asking
 * @param {Function} app.nextInvoiceNumber - Suggested number for a new invoice
 */
export function createAgentApi(app) {
    /**
     * Work out the invoice that input would produce, without applying it.
     * In merge mode, when the form still holds the last generated invoice
     * and no number is sent, move on to the next number and today's date,
     * so that billing a new customer does not reuse the last invoice's number.
     */
    function prepare(input, mode) {
        const { data: partial, errors } = normalizeInput(input);
        let base;
        if (mode === 'merge') {
            base = getDataFromForm();
            const sentInvoice = partial.invoice || {};
            const lastNumber = app.lastInvoiceNumber();
            if (sentInvoice.number === undefined && lastNumber && base.invoice.number === lastNumber) {
                base.invoice.number = app.nextInvoiceNumber();
                base.invoice.date = todayIso();
                base.invoice.dueDate = '';
            }
        } else {
            base = blankInvoice(app.nextInvoiceNumber());
        }
        return { combined: combine(base, partial), errors };
    }

    /**
     * Put agent input into the form.
     * @param {Object} input - Invoice input
     * @param {Object} [options]
     * @param {'replace'|'merge'} [options.mode='replace'] - replace starts from a blank invoice;
     *   merge keeps whatever is already in the form (e.g. saved seller details)
     */
    function fill(input, options = {}) {
        const mode = options.mode === 'merge' ? 'merge' : 'replace';
        const { combined, errors } = prepare(input, mode);
        if (errors.length > 0) {
            // Report everything at once: bad values and fields still missing
            return { ok: false, applied: false, errors: withMissing(errors, combined) };
        }
        const backedUp = app.backupDraft();
        app.applyData(combined, { source: 'agent', backedUp });
        const current = getDataFromForm();
        return {
            ok: true,
            applied: true,
            mode,
            previousDraftSaved: backedUp,
            missing: getValidationErrors(current),
            summary: summarize(current)
        };
    }

    /**
     * Fill (optionally) and generate the invoice: validates, shows the
     * preview and saves it to history.
     */
    function generate(input, options = {}) {
        if (input !== undefined && input !== null) {
            const filled = fill(input, options);
            if (!filled.ok) return { ok: false, generated: false, errors: filled.errors };
        }
        const result = app.generate();
        if (!result.ok) {
            return { ok: false, generated: false, errors: result.errors, summary: summarize(result.data) };
        }
        return { ok: true, generated: true, summary: summarize(result.data) };
    }

    function requireValid() {
        const data = getDataFromForm();
        const errors = getValidationErrors(data);
        return { data, errors };
    }

    const pdfError = (error) => ({
        ok: false,
        errors: [{ path: '', field: null, message: `The PDF could not be created: ${error?.message || error}` }]
    });

    async function getPdf() {
        const { data, errors } = requireValid();
        if (errors.length > 0) return { ok: false, errors };
        try {
            const base64 = await getPdfBase64(data);
            return { ok: true, filename: getPdfFilename(data), mimeType: 'application/pdf', base64 };
        } catch (error) {
            return pdfError(error);
        }
    }

    async function downloadPdf() {
        const { data, errors } = requireValid();
        if (errors.length > 0) return { ok: false, errors };
        try {
            const filename = await savePdf(data);
            return { ok: true, filename };
        } catch (error) {
            return pdfError(error);
        }
    }

    return {
        version: AGENT_API_VERSION,
        schemaUrl: SCHEMA_URL,
        getSchema: () => JSON.parse(JSON.stringify(INVOICE_INPUT_SCHEMA)),
        getInvoice: () => {
            const data = getDataFromForm();
            return { invoice: toInputShape(data), summary: summarize(data), missing: getValidationErrors(data) };
        },
        validate: (input, options = {}) => {
            if (input === undefined) {
                const errors = getValidationErrors(getDataFromForm());
                return { ok: errors.length === 0, errors };
            }
            const { combined, errors } = prepare(input, options.mode === 'merge' ? 'merge' : 'replace');
            const allErrors = errors.length > 0 ? withMissing(errors, combined) : getValidationErrors(combined);
            return { ok: allErrors.length === 0, errors: allErrors };
        },
        fill,
        generate,
        getPdf,
        downloadPdf,
        reset: () => {
            app.reset();
            return { ok: true };
        }
    };
}

/**
 * Wrap a result as an MCP-style tool result. Plain JSON text works with
 * every WebMCP client seen so far; structuredContent carries the same data.
 */
function toolResult(value) {
    return {
        content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        structuredContent: value,
        isError: value?.ok === false
    };
}

/**
 * Tool definitions for WebMCP.
 * @param {Object} api - Result of createAgentApi
 */
export function getWebMcpTools(api) {
    const fillSchema = {
        type: 'object',
        properties: {
            ...INVOICE_INPUT_SCHEMA.properties,
            mode: {
                type: 'string',
                enum: ['replace', 'merge'],
                description: 'replace (default) starts from a blank invoice. merge keeps what is already in the form, such as the user\'s saved seller details, and overwrites only the fields you send.'
            }
        },
        additionalProperties: false
    };

    const splitMode = (args = {}) => {
        const { mode, ...input } = args || {};
        return { input, options: { mode } };
    };

    return [
        {
            name: 'get_invoice',
            title: 'Read current invoice',
            description: 'Read the invoice currently in the Rebill form, including saved seller details, computed totals and any fields still missing before it can be generated.',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            annotations: { readOnlyHint: true },
            execute: async () => toolResult(api.getInvoice())
        },
        {
            name: 'fill_invoice',
            title: 'Fill invoice form',
            description: 'Fill the Rebill invoice form without generating it, so the user can review. Totals are calculated for you. The user\'s previous draft is kept and can be restored. Returns the totals and anything still missing.',
            inputSchema: fillSchema,
            execute: async (args) => {
                const { input, options } = splitMode(args);
                return toolResult(api.fill(input, options));
            }
        },
        {
            name: 'generate_invoice',
            title: 'Generate invoice',
            description: 'Fill the form (if fields are given), validate, show the invoice preview and save it to the user\'s local history, replacing any saved invoice with the same number. Call with no fields to generate what is already in the form. Then call download_invoice_pdf to save the PDF.',
            inputSchema: fillSchema,
            annotations: { destructiveHint: true },
            execute: async (args) => {
                const { input, options } = splitMode(args);
                const hasInput = Object.keys(input).length > 0;
                return toolResult(api.generate(hasInput ? input : undefined, options));
            }
        },
        {
            name: 'download_invoice_pdf',
            title: 'Download invoice PDF',
            description: 'Create the PDF of the current invoice and save it to the user\'s downloads. Set include_base64 to also get the PDF bytes back as base64.',
            inputSchema: {
                type: 'object',
                properties: {
                    include_base64: { type: 'boolean', description: 'Also return the PDF as base64. Default false.' }
                },
                additionalProperties: false
            },
            execute: async (args = {}) => {
                const downloaded = await api.downloadPdf();
                if (!downloaded.ok || !args?.include_base64) return toolResult(downloaded);
                const pdf = await api.getPdf();
                if (!pdf.ok) return toolResult(pdf);
                return toolResult({ ...downloaded, base64: pdf.base64, mimeType: pdf.mimeType });
            }
        }
    ];
}

/**
 * Register the tools with WebMCP if the browser offers it.
 * The API is a draft and has moved: current drafts use
 * document.modelContext.registerTool(tool, { signal }); early builds used
 * navigator.modelContext, and some polyfills only offer provideContext().
 * @param {Object} api - Result of createAgentApi
 * @returns {Promise<boolean>} True if tools were registered
 */
export async function registerWebMcpTools(api) {
    const modelContext = (typeof document !== 'undefined' && document.modelContext)
        || (typeof navigator !== 'undefined' && navigator.modelContext);
    if (!modelContext) return false;

    const tools = getWebMcpTools(api);
    try {
        if (typeof modelContext.registerTool === 'function') {
            const controller = new AbortController();
            for (const tool of tools) {
                await modelContext.registerTool(tool, { signal: controller.signal });
            }
            return true;
        }
        if (typeof modelContext.provideContext === 'function') {
            await modelContext.provideContext({ tools });
            return true;
        }
    } catch (error) {
        console.warn('Rebill: could not register WebMCP tools:', error);
    }
    return false;
}

/**
 * Decode an invoice from a prefill link: #invoice=<url-encoded JSON> or
 * #invoice=<base64url JSON>. Links only ever fill the form; they cannot
 * generate the invoice or merge with saved details.
 * @param {string} hash - location.hash
 * @returns {null|{input?: Object, error?: string}}
 */
export function parsePrefillHash(hash) {
    if (!hash || hash.length < 2) return null;
    const raw = hash.slice(1);
    const match = raw.match(/(^|&)invoice=/);
    if (!match) return null;
    const value = raw.slice(match.index + match[0].length);

    const decodings = (text) => {
        const results = [];
        try {
            results.push(decodeURIComponent(text));
        } catch (error) {
            // A raw "%" in the JSON (e.g. "10% off"): decode only the valid
            // %XX runs the browser added, such as %20 and %22
            results.push(text.replace(/(%[0-9A-Fa-f]{2})+/g, (run) => {
                try {
                    return decodeURIComponent(run);
                } catch (innerError) {
                    return run;
                }
            }));
        }
        results.push(text);
        return results;
    };

    const tryParse = (text) => {
        for (const candidate of decodings(text)) {
            try {
                const parsed = JSON.parse(candidate);
                if (parsed && typeof parsed === 'object') return parsed;
            } catch (error) {
                // not JSON in this form
            }
        }
        try {
            const base64 = text.replace(/-/g, '+').replace(/_/g, '/');
            const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
            const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
            const parsed = JSON.parse(new TextDecoder().decode(bytes));
            if (parsed && typeof parsed === 'object') return parsed;
        } catch (error) {
            // not base64 JSON either
        }
        return undefined;
    };

    let input = tryParse(value);
    // Ignore other parameters after an encoded invoice, e.g. &utm_source=x
    let rest = value;
    while (input === undefined && /&[\w-]+=[^&]*$/.test(rest)) {
        rest = rest.replace(/&[\w-]+=[^&]*$/, '');
        input = tryParse(rest);
    }
    if (input === undefined) {
        return { error: 'The invoice in this link could not be read. It must be URL-encoded JSON or base64url JSON.' };
    }
    return { input };
}
