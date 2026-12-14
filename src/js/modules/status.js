/**
 * Status Module
 * Inline messages in place of alert(), which blocks the page and which
 * browser agents often cannot read or dismiss.
 */

/**
 * Show a message in the form's status region.
 * @param {string} message - Main message
 * @param {Object} [options]
 * @param {'error'|'success'|'info'} [options.type='info']
 * @param {Array<string>} [options.details] - Bullet points, e.g. missing fields
 * @param {{label: string, onClick: Function}} [options.action] - Optional button
 * @param {boolean} [options.scroll=false] - Scroll the message into view
 */
export function showStatus(message, options = {}) {
    const region = document.getElementById('formStatus');
    if (!region) return;
    const { type = 'info', details = [], action, scroll = false } = options;

    region.replaceChildren();
    region.dataset.type = type;

    const text = document.createElement('p');
    text.className = 'form-status-message';
    text.textContent = message;
    region.appendChild(text);

    if (details.length > 0) {
        const list = document.createElement('ul');
        list.className = 'form-status-details';
        details.forEach((detail) => {
            const li = document.createElement('li');
            li.textContent = detail;
            list.appendChild(li);
        });
        region.appendChild(list);
    }

    if (action) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'ghost small';
        button.textContent = action.label;
        button.addEventListener('click', () => {
            action.onClick();
        });
        region.appendChild(button);
    }

    region.hidden = false;
    if (scroll) region.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/**
 * Hide the status region.
 */
export function clearStatus() {
    const region = document.getElementById('formStatus');
    if (!region) return;
    region.hidden = true;
    region.replaceChildren();
    delete region.dataset.type;
}

/**
 * Mark the form fields named in validation errors as invalid, and clear
 * the mark from the rest.
 * @param {Array<{field: string|null}>} errors
 */
export function markInvalidFields(errors) {
    document.querySelectorAll('#billForm [aria-invalid="true"]').forEach((el) => {
        el.removeAttribute('aria-invalid');
    });
    errors.forEach((error) => {
        if (!error.field) return;
        const el = document.getElementById(error.field);
        if (el) el.setAttribute('aria-invalid', 'true');
    });
}
