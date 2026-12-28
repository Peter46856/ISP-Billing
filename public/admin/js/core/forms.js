import { $, state } from './state.js';
import { button, el, field, getLoader, reason } from './dom.js';
import { api } from './api.js';

export function notice(message, error = false) {
    $('notice').textContent = message;
    $('notice').className = error ? 'error' : '';
    $('notice').hidden = !message;
}

export function showInvitation(result) {
    state.invitationLinks.set(result.invitation_id, result);
    $('invitation-link').value = window.location.origin + '/activate/#' + result.invitation_token;
    $('invitation-expiry').textContent = 'Expires: ' + new Date(result.expires_at).toLocaleString();
    $('copy-status').textContent = '';
    $('invitation-dialog').showModal();
    $('invitation-link').focus();
    $('invitation-link').select();
}

export function readForm(form) {
    const data = {};
    for (const [key, value] of new FormData(form)) {
        if (key in data) { if (!Array.isArray(data[key])) data[key] = [data[key]]; data[key].push(value); }
        else data[key] = value;
    }
    state.arrayFields.forEach(name => {
        if (!Array.isArray(data[name])) data[name] = data[name] === undefined ? [] : [data[name]];
    });
    return data;
}

export function modal(title, help, fields, submit, saveLabel = 'Save', afterSave) {
    $('form-title').textContent = title;
    $('form-help').textContent = help;
    $('fields').replaceChildren();
    $('form-error').textContent = '';
    $('save').textContent = saveLabel;
    state.arrayFields = new Set();
    const labels = [];
    fields.forEach(f => {
        if (f.type === 'checkboxes') {
            state.arrayFields.add(f.name);
            const group = el('fieldset'), legend = el('legend', f.label);
            group.append(legend);
            (f.options || []).forEach(([value, text]) => {
                const optionLabel = el('label'), checkbox = el('input');
                checkbox.type = 'checkbox'; checkbox.name = f.name; checkbox.value = value;
                if (Array.isArray(f.value) && f.value.includes(value)) checkbox.checked = true;
                optionLabel.append(checkbox, document.createTextNode(' ' + text));
                group.append(optionLabel);
            });
            labels.push(group); $('fields').append(group); return;
        }
        const label = el('label', f.label);
        const input = el(f.type === 'select' ? 'select' : f.type === 'textarea' ? 'textarea' : 'input');
        input.id = 'field-' + f.name; label.htmlFor = input.id; input.name = f.name;
        input.required = f.required !== false;
        if (input.tagName === 'INPUT') input.type = f.type;
        if (f.options) f.options.forEach(([value, text]) => {
            const o = el('option', text); o.value = value; input.append(o);
        });
        ['min', 'max', 'step', 'maxLength', 'minLength', 'pattern', 'placeholder', 'autocomplete', 'readOnly']
            .forEach(attr => { if (f[attr] !== undefined) input[attr] = f[attr]; });
        if (f.value !== undefined) input.value = f.value;
        if (f.when) { label.dataset.whenField = f.when.field; label.dataset.whenValue = String(f.when.equals); }
        label.append(input); labels.push(label); $('fields').append(label);
    });
    function applyConditions() {
        labels.forEach(label => {
            if (!label.dataset.whenField) return;
            const control = $('field-' + label.dataset.whenField);
            const visible = !control || control.value === label.dataset.whenValue;
            label.hidden = !visible;
            const input = label.querySelector('input, select, textarea');
            if (input) input.disabled = !visible;
        });
    }
    $('fields').onchange = applyConditions;
    $('fields').oninput = applyConditions;
    applyConditions();
    $('action-form').onsubmit = async event => {
        event.preventDefault(); if (state.saving) return;
        state.saving = true; $('save').disabled = true; $('close-dialog').disabled = true;
        $('form-error').textContent = '';
        try {
            const result = await submit(readForm($('action-form')));
            if (result?.invitation_token) state.invitationLinks.set(result.invitation_id, result);
            if (state.token) {
                $('form-dialog').close();
                const message = afterSave ? await afterSave(result) : await getLoader()();
                if (!state.token) return;
                notice(typeof message === 'string' ? message : 'Saved successfully.');
                if (result?.invitation_token) showInvitation(result);
            }
        } catch (err) {
            $('form-error').textContent = err.message + ' If the result is uncertain, retry this same form before starting another operation.';
        } finally {
            state.saving = false; $('save').disabled = false; $('close-dialog').disabled = false;
        }
    };
    $('form-dialog').showModal();
}

export function archivedToggle(key, refresh) {
    return button(state.showArchived[key] ? 'Hide archived' : 'Show archived', () => {
        state.showArchived[key] = !state.showArchived[key];
        refresh();
    }, true);
}

// Every destructive action needs an audit reason plus the record reference
// typed exactly. The server validates both again; this only prevents
// accidental clicks.
export function archiveRecord(title, help, route, reference, success, refresh, method = 'DELETE', saveLabel = 'Remove', confirmPrompt) {
    modal(title, help, [
        field('confirm', confirmPrompt || 'Type "' + reference + '" exactly to confirm', 'text', { autocomplete: 'off' }),
        reason(),
    ], d => api(route, method, d), saveLabel, async result => {
        await (refresh || getLoader())();
        if (!state.token) return '';
        return success(result);
    });
}

export function restoreRecord(title, help, route, refresh, success = 'Record restored.') {
    modal(title, help, [reason()], d => api(route, 'POST', d), 'Restore', async result => {
        await (refresh || getLoader())();
        if (!state.token) return '';
        return typeof success === 'function' ? success(result) : success;
    });
}
