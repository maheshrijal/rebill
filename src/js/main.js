/**
 * Rebill - Invoice Generator
 * Main Application Entry Point
 */

// Import modules
import { getValue, setValue } from './modules/dom.js';
import { parseNumber } from './modules/formatters.js';
import { saveDraft, loadDraft, clearDraft } from './modules/storage.js';
import {
    getHistory,
    saveToHistory,
    deleteFromHistory,
    clearHistory,
    getHistoryEntry,
    renderHistoryList,
    toggleHistoryPanel
} from './modules/history.js';
import { addItemRow, renderItemsForm, ensureAtLeastOneItemRow, relabelItemRows } from './modules/items.js';
import { renderInvoice, isInvoiceVisible } from './modules/invoice.js';
import {
    getValidationErrors,
    syncFromForm,
    applyDataToForm
} from './modules/form.js';
import { downloadPDF, shareInvoice } from './modules/pdf.js';
import {
    exportJsonToTextarea,
    downloadJsonFile,
    importJsonData,
    handleFileImport
} from './modules/json-io.js';
import { showStatus, clearStatus, markInvalidFields } from './modules/status.js';
import { createAgentApi, registerWebMcpTools, parsePrefillHash } from './modules/agent.js';

// Constants
const LAST_NUMBER_KEY = 'invoice.lastNumber';
const PREVIOUS_DRAFT_KEY = 'invoice.draft.previous';

// State
let isApplyingData = false;

/**
 * Suggest the number for a new invoice: the last generated number plus one,
 * keeping any prefix and zero padding (INV-009 -> INV-010).
 * @returns {string} Suggested invoice number
 */
function nextInvoiceNumber() {
    const lastNumber = localStorage.getItem(LAST_NUMBER_KEY);
    if (!lastNumber) return getValue('invoiceNumber') || '1';
    const match = String(lastNumber).match(/^(.*?)(\d+)(\D*)$/);
    if (!match) return '1';
    const [, prefix, digits, suffix] = match;
    const next = String(parseInt(digits, 10) + 1).padStart(digits.length, '0');
    return `${prefix}${next}${suffix}`;
}

/**
 * Generate bill from form data
 * @returns {{ok: boolean, errors: Array, data: Object}} Result, for the agent API
 */
function generateBill() {
    const data = syncFromForm({ showInvoice: isInvoiceVisible() });
    const errors = getValidationErrors(data);
    markInvalidFields(errors);
    if (errors.length > 0) {
        showStatus('Please fill in all required fields and add at least one line item.', {
            type: 'error',
            details: errors.map((error) => error.message),
            scroll: true
        });
        return { ok: false, errors, data };
    }
    clearStatus();
    data.meta.showInvoice = true;
    saveDraft(data);
    renderInvoice(data);
    localStorage.setItem(LAST_NUMBER_KEY, data.invoice.number);
    saveToHistory(data);
    document.getElementById('invoice').scrollIntoView({ behavior: 'smooth' });
    return { ok: true, errors: [], data };
}

/**
 * Put complete invoice data into the form, re-rendering the preview if it is showing
 * @param {Object} data - Invoice data in Rebill's internal shape
 */
function applyData(data) {
    const showInvoice = isInvoiceVisible();
    isApplyingData = true;
    try {
        applyDataToForm({ ...data, meta: { ...(data.meta || {}), showInvoice } }, (options) => {
            syncFromForm(options);
        });
    } finally {
        isApplyingData = false;
    }
    markInvalidFields([]);
}

/**
 * Load invoice from history by ID
 * @param {number} id - History entry ID
 */
function loadFromHistory(id) {
    const entry = getHistoryEntry(id);
    if (!entry || !entry.data) return;
    isApplyingData = true;
    applyDataToForm(entry.data, (options) => {
        syncFromForm(options);
    });
    isApplyingData = false;
    toggleHistoryPanel(false);
}

/**
 * Reset the current draft
 */
function resetDraft() {
    const shouldReset = confirm('Reset the current draft? Your stored draft will be cleared.');
    if (!shouldReset) return;
    resetForm();
}

/**
 * Clear the form and the stored draft, without asking
 */
function resetForm() {
    clearDraft();
    clearStatus();
    markInvalidFields([]);
    document.getElementById('invoice').style.display = 'none';
    document.getElementById('invoicePlaceholder').style.display = 'flex';
    document.getElementById('downloadBtn').style.display = 'none';
    document.getElementById('shareBtn').style.display = 'none';
    setValue('jsonData', '');

    // Reset all form fields
    setValue('sellerName', '');
    setValue('sellerAddress', '');
    setValue('sellerEmail', '');
    setValue('sellerPhone', '');
    setValue('billToName', '');
    setValue('billToAddress', '');
    setValue('billToEmail', '');
    setValue('billToPhone', '');
    setValue('invoiceTitle', 'INVOICE');
    setValue('invoiceDueDate', '');
    setValue('currencyCode', 'INR');
    setValue('taxRate', '0');
    setValue('discountAmount', '0');
    setValue('invoiceNotes', '');
    setValue('invoiceInstructions', '');

    const today = new Date().toISOString().split('T')[0];
    setValue('invoiceDate', today);

    setValue('invoiceNumber', localStorage.getItem(LAST_NUMBER_KEY) ? nextInvoiceNumber() : '1');

    renderItemsForm([]);
    ensureAtLeastOneItemRow(addItemRow);
    syncFromForm({ render: false, showInvoice: false });
}

/**
 * Attach all event handlers
 */
function attachEventHandlers() {
    const form = document.getElementById('billForm');
    form.addEventListener('input', () => {
        if (isApplyingData) return;
        const shouldRender = isInvoiceVisible();
        syncFromForm({ render: shouldRender });
    });

    document.getElementById('addItemBtn').addEventListener('click', () => {
        addItemRow({ description: '', quantity: 1, unitPrice: 0 });
        syncFromForm({ render: isInvoiceVisible() });
    });

    const itemsContainer = document.getElementById('itemsContainer');
    itemsContainer.addEventListener('click', (event) => {
        if (!event.target.classList.contains('remove-item')) return;
        const row = event.target.closest('.item-row');
        if (row) row.remove();
        ensureAtLeastOneItemRow(addItemRow);
        relabelItemRows();
        syncFromForm({ render: isInvoiceVisible() });
    });

    document.getElementById('exportJsonBtn').addEventListener('click', exportJsonToTextarea);
    document.getElementById('downloadJsonBtn').addEventListener('click', downloadJsonFile);
    document.getElementById('importJsonBtn').addEventListener('click', () => {
        const raw = getValue('jsonData');
        if (!raw.trim()) {
            showStatus('Paste invoice JSON first.', { type: 'error', scroll: true });
            return;
        }
        isApplyingData = true;
        importJsonData(raw, (options) => {
            syncFromForm(options);
        });
        isApplyingData = false;
    });

    document.getElementById('importFile').addEventListener('change', (event) => {
        handleFileImport(event, (options) => {
            isApplyingData = true;
            syncFromForm(options);
            isApplyingData = false;
        });
    });
    document.getElementById('resetDraftBtn').addEventListener('click', resetDraft);

    // Invoice number increment/decrement buttons
    document.getElementById('incrementInvoice').addEventListener('click', () => {
        const input = document.getElementById('invoiceNumber');
        const current = parseNumber(input.value, 0);
        input.value = current + 1;
        syncFromForm({ render: isInvoiceVisible() });
    });

    document.getElementById('decrementInvoice').addEventListener('click', () => {
        const input = document.getElementById('invoiceNumber');
        const current = parseNumber(input.value, 0);
        if (current > 1) {
            input.value = current - 1;
            syncFromForm({ render: isInvoiceVisible() });
        }
    });

    // Drag and drop support for JSON textarea
    const jsonTextarea = document.getElementById('jsonData');

    jsonTextarea.addEventListener('dragover', (e) => {
        e.preventDefault();
        jsonTextarea.classList.add('drag-over');
    });

    jsonTextarea.addEventListener('dragleave', (e) => {
        e.preventDefault();
        jsonTextarea.classList.remove('drag-over');
    });

    jsonTextarea.addEventListener('drop', (e) => {
        e.preventDefault();
        jsonTextarea.classList.remove('drag-over');

        const file = e.dataTransfer.files[0];
        if (!file) return;

        if (!file.name.endsWith('.json') && file.type !== 'application/json') {
            showStatus('Please drop a .json file.', { type: 'error', scroll: true });
            return;
        }

        const reader = new FileReader();
        reader.onload = () => {
            importJsonData(reader.result, (options) => {
                isApplyingData = true;
                syncFromForm(options);
                isApplyingData = false;
            });
        };
        reader.readAsText(file);
    });

    // History panel handlers
    document.getElementById('historyToggle').addEventListener('click', () => toggleHistoryPanel());
    document.getElementById('clearHistoryBtn').addEventListener('click', () => {
        clearHistory();
        renderHistoryList();
    });

    const historyList = document.getElementById('historyList');
    
    historyList.addEventListener('click', (e) => {
        const deleteBtn = e.target.closest('.history-item-delete');
        if (deleteBtn) {
            e.stopPropagation();
            const id = parseInt(deleteBtn.dataset.id, 10);
            deleteFromHistory(id);
            renderHistoryList();
            return;
        }

        const item = e.target.closest('.history-item');
        if (item) {
            const id = parseInt(item.dataset.id, 10);
            loadFromHistory(id);
        }
    });

    // Keyboard support for history items (they have role="button")
    historyList.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        
        const item = e.target.closest('.history-item');
        if (item && !e.target.closest('.history-item-delete')) {
            e.preventDefault();
            const id = parseInt(item.dataset.id, 10);
            loadFromHistory(id);
        }
    });
}

/**
 * True if a draft holds anything worth keeping
 * @param {Object|null} draft
 */
function draftHasContent(draft) {
    if (!draft) return false;
    const text = [
        draft.seller?.name, draft.seller?.address,
        draft.billTo?.name, draft.billTo?.address,
        ...(draft.items || []).map((item) => item.description)
    ];
    return text.some((value) => String(value ?? '').trim() !== '');
}

/**
 * Restore the draft that a prefill link replaced
 */
function restorePreviousDraft() {
    const raw = localStorage.getItem(PREVIOUS_DRAFT_KEY);
    if (!raw) return;
    try {
        const previous = JSON.parse(raw);
        const wasShowing = Boolean(previous.meta?.showInvoice);
        applyData(previous);
        if (wasShowing) renderInvoice(syncFromForm({ showInvoice: true }));
        localStorage.removeItem(PREVIOUS_DRAFT_KEY);
        showStatus('Your previous draft is back.', { type: 'success' });
    } catch (error) {
        showStatus('The previous draft could not be restored.', { type: 'error' });
    }
}

/**
 * Apply an invoice passed in the URL fragment (#invoice=...), then remove
 * it from the address bar so a reload does not apply it again.
 * @param {Object} api - Agent API
 */
function applyPrefillFromHash(api) {
    const prefill = parsePrefillHash(window.location.hash);
    if (!prefill) return;
    history.replaceState(null, '', window.location.pathname + window.location.search);

    if (prefill.error) {
        showStatus(prefill.error, { type: 'error' });
        return;
    }

    const currentDraft = loadDraft();
    const replacing = prefill.mode !== 'merge' && draftHasContent(currentDraft);

    const filled = api.fill(prefill.input, { mode: prefill.mode });
    if (!filled.ok) {
        showStatus('The invoice in this link has problems and was not loaded.', {
            type: 'error',
            details: filled.errors.map((error) => error.message)
        });
        return;
    }
    if (replacing) {
        localStorage.setItem(PREVIOUS_DRAFT_KEY, JSON.stringify(currentDraft));
    }

    const restoreAction = replacing
        ? { label: 'Restore previous draft', onClick: restorePreviousDraft }
        : undefined;

    if (prefill.generate) {
        const result = api.generate();
        if (!result.ok) {
            showStatus('Invoice loaded from link, but it cannot be generated yet.', {
                type: 'error',
                details: result.errors.map((error) => error.message),
                action: restoreAction
            });
            return;
        }
    }
    showStatus(
        prefill.generate ? 'Invoice loaded from link and generated.' : 'Invoice loaded from link. Review it, then click Generate Bill.',
        { type: 'success', action: restoreAction }
    );
}

/**
 * Initialize the application
 */
function init() {
    const today = new Date().toISOString().split('T')[0];
    if (!getValue('invoiceDate')) {
        setValue('invoiceDate', today);
    }

    attachEventHandlers();

    const storedDraft = loadDraft();
    if (storedDraft) {
        isApplyingData = true;
        applyDataToForm(storedDraft, (options) => {
            syncFromForm(options);
        });
        isApplyingData = false;
        if (storedDraft.meta?.showInvoice) {
            renderInvoice(storedDraft);
        }
    } else {
        const lastNumber = localStorage.getItem(LAST_NUMBER_KEY);
        if (lastNumber && !getValue('invoiceNumber')) {
            setValue('invoiceNumber', nextInvoiceNumber());
        }

        ensureAtLeastOneItemRow(addItemRow);
        syncFromForm({ render: false, showInvoice: false });
    }

    // Agent interface: window.rebill, WebMCP tools and #invoice= prefill links
    const api = createAgentApi({
        applyData,
        generate: generateBill,
        reset: resetForm,
        nextInvoiceNumber
    });
    window.rebill = Object.freeze(api);
    registerWebMcpTools(api);
    applyPrefillFromHash(api);
    window.addEventListener('hashchange', () => applyPrefillFromHash(api));
}

// Initialize on DOM ready
document.addEventListener('DOMContentLoaded', () => {
    init();

    // Attach button handlers (moved from inline onclick)
    document.getElementById('generateBillBtn').addEventListener('click', generateBill);
    document.getElementById('downloadBtn').addEventListener('click', downloadPDF);
    document.getElementById('shareBtn').addEventListener('click', shareInvoice);
});
