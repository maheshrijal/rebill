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
const DRAFT_BACKUPS_KEY = 'invoice.draft.backups';
// Set while the form holds what a link or agent wrote and the user has not edited it
const AGENT_FILLED_KEY = 'invoice.draft.agentFilled';
const MAX_DRAFT_BACKUPS = 5;
const DRAFT_BACKUP_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

// State
let isApplyingData = false;

/**
 * Today's date in the user's time zone, as YYYY-MM-DD
 */
function todayIso() {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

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
    const backups = getDraftBackups();
    showStatus(`Invoice ${data.invoice.number} generated. Use Download PDF to save it.`, {
        type: 'success',
        action: localStorage.getItem(AGENT_FILLED_KEY) && backups.length > 0 ? restoreAction() : undefined
    });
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
function applyData(data, context = {}) {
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
    if (context.source === 'agent') {
        localStorage.setItem(AGENT_FILLED_KEY, '1');
        showStatus('The form was filled in by an agent. Check it before you send the invoice.', {
            type: 'info',
            action: context.backedUp ? restoreAction() : undefined
        });
    }
}

/**
 * Hide the invoice preview and its buttons
 */
function hidePreview() {
    document.getElementById('invoice').style.display = 'none';
    document.getElementById('invoicePlaceholder').style.display = 'flex';
    document.getElementById('downloadBtn').style.display = 'none';
    document.getElementById('shareBtn').style.display = 'none';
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
    localStorage.removeItem(AGENT_FILLED_KEY);
    clearStatus();
    markInvalidFields([]);
    hidePreview();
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

    setValue('invoiceDate', todayIso());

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
        // Once the user edits it, the draft is theirs and worth backing up
        localStorage.removeItem(AGENT_FILLED_KEY);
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
 * Drafts saved before a link or an agent replaced the form, newest first.
 * Old backups are dropped.
 * @returns {Array<{savedAt: number, draft: Object}>}
 */
function getDraftBackups() {
    try {
        const backups = JSON.parse(localStorage.getItem(DRAFT_BACKUPS_KEY) || '[]');
        if (!Array.isArray(backups)) return [];
        const cutoff = Date.now() - DRAFT_BACKUP_MAX_AGE_MS;
        return backups.filter((backup) => backup && backup.draft && backup.savedAt > cutoff);
    } catch (error) {
        return [];
    }
}

function setDraftBackups(backups) {
    try {
        if (backups.length === 0) {
            localStorage.removeItem(DRAFT_BACKUPS_KEY);
        } else {
            localStorage.setItem(DRAFT_BACKUPS_KEY, JSON.stringify(backups.slice(0, MAX_DRAFT_BACKUPS)));
        }
    } catch (error) {
        console.warn('Failed to save draft backup:', error);
    }
}

/**
 * Keep a copy of the current draft before it is replaced, unless it is
 * empty, the same as the newest copy, or something a link or agent wrote
 * that the user never touched (so repeated agent fills cannot push the
 * user's own draft out of the list).
 * @returns {boolean} True if a draft of the user's is kept
 */
function backupDraft() {
    const draft = getDataFromFormSafe();
    if (localStorage.getItem(AGENT_FILLED_KEY)) return getDraftBackups().length > 0;
    if (!draftHasContent(draft)) return false;
    const backups = getDraftBackups();
    const comparable = (value) => JSON.stringify({ ...value, meta: undefined, totals: undefined });
    if (backups[0] && comparable(backups[0].draft) === comparable(draft)) return true;
    setDraftBackups([{ savedAt: Date.now(), draft }, ...backups]);
    return true;
}

function getDataFromFormSafe() {
    return syncFromForm({ render: false, showInvoice: isInvoiceVisible() });
}

function restoreAction() {
    return { label: 'Restore previous draft', onClick: restorePreviousDraft };
}

/**
 * Bring back the newest kept draft
 */
function restorePreviousDraft() {
    const [latest, ...rest] = getDraftBackups();
    if (!latest) {
        showStatus('There is no earlier draft to restore.', { type: 'info' });
        return;
    }
    const previous = latest.draft;
    const wasShowing = Boolean(previous.meta?.showInvoice);
    applyData(previous);
    localStorage.removeItem(AGENT_FILLED_KEY);
    if (wasShowing) {
        renderInvoice(syncFromForm({ showInvoice: true }));
    } else {
        hidePreview();
        syncFromForm({ render: false, showInvoice: false });
    }
    setDraftBackups(rest);
    showStatus('Your previous draft is back.', {
        type: 'success',
        action: rest.length > 0 ? restoreAction() : undefined
    });
}

/**
 * Fill the form from an invoice passed in the URL fragment (#invoice=...),
 * then remove it from the address bar so a reload does not apply it again.
 *
 * A link only fills the form. It always replaces the whole invoice and
 * never merges with the user's saved details, never generates the invoice
 * and never touches history, so a link cannot quietly put someone else's
 * payment details on an invoice under the user's own business name.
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

    const filled = api.fill(prefill.input, { mode: 'replace' });
    if (!filled.ok) {
        showStatus('The invoice in this link has problems and was not loaded.', {
            type: 'error',
            details: filled.errors.map((error) => error.message)
        });
        return;
    }
    hidePreview();
    syncFromForm({ render: false, showInvoice: false });

    showStatus('This invoice was filled in from a link. Check every detail, especially the seller and the payment instructions, then click Generate Bill.', {
        type: 'info',
        action: filled.previousDraftSaved ? restoreAction() : undefined
    });
}

/**
 * Initialize the application
 */
function init() {
    if (!getValue('invoiceDate')) {
        setValue('invoiceDate', todayIso());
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
        if (!getValue('invoiceNumber')) {
            setValue('invoiceNumber', localStorage.getItem(LAST_NUMBER_KEY) ? nextInvoiceNumber() : '1');
        }

        ensureAtLeastOneItemRow(addItemRow);
        syncFromForm({ render: false, showInvoice: false });
    }

    // Agent interface: window.rebill, WebMCP tools and #invoice= prefill links
    const api = createAgentApi({
        applyData,
        generate: generateBill,
        reset: () => {
            backupDraft();
            resetForm();
        },
        nextInvoiceNumber,
        lastInvoiceNumber: () => localStorage.getItem(LAST_NUMBER_KEY) || '',
        backupDraft
    });
    window.rebill = Object.freeze(api);
    registerWebMcpTools(api);
    // Read links on load and when an agent changes the hash of an open tab.
    // A link only fills the form (with a backup), and the Cross-Origin-Opener-Policy
    // header stops other sites from steering this tab.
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
