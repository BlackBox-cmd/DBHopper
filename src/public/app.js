const $ = (selector) => document.querySelector(selector);
const tested = { source: false, target: false };
let profiles = [];
let loadedProfileId = null;
let currentUser = null;
let settingsLoaded = false;

/**
 * Fetch CSRF token from the server and store it in window.csrfToken.
 * Called on app initialization before any state-changing requests.
 */
async function fetchCSRFToken() {
  try {
    const response = await fetch('/api/csrf-token', {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
    });
    const data = await response.json();
    if (data.csrfToken) {
      window.csrfToken = data.csrfToken;
      return true;
    }
  } catch (error) {
    console.error('Failed to fetch CSRF token:', error);
  }
  return false;
}

async function api(url, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const isStateChanging = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
  
  try {
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    
    // Add CSRF token for state-changing requests
    if (isStateChanging && window.csrfToken) {
      headers['X-CSRF-Token'] = window.csrfToken;
    }
    
    let response = await fetch(`/api${url}`, { ...options, headers });
    let data = await response.json().catch(() => ({ ok: false, error: `Request failed with status ${response.status}` }));
    
    // Handle CSRF token refresh on 403 with CSRF error
    if (response.status === 403 && data.error && data.error.includes('CSRF') && !options._csrfRetried) {
      // Fetch new token and retry once
      const tokenFetched = await fetchCSRFToken();
      if (tokenFetched) {
        options._csrfRetried = true;
        headers['X-CSRF-Token'] = window.csrfToken;
        response = await fetch(`/api${url}`, { ...options, headers });
        data = await response.json().catch(() => ({ ok: false, error: `Request failed with status ${response.status}` }));
      }
    }
    
    if (response.status === 401) showLogin();
    return data;
  } catch (error) {
    return { ok: false, error: `Network error: ${error.message}` };
  }
}

function showLogin() { $('#app-view').hidden = true; $('#logout-btn').hidden = true; $('#login-view').hidden = false; }
function showApp() {
  $('#login-view').hidden = true;
  $('#app-view').hidden = false;
  $('#logout-btn').hidden = false;
  const roleBadge = $('#current-role');
  if (currentUser) {
    roleBadge.textContent = `Role: ${currentUser.role}`;
    roleBadge.className = `role-badge ${currentUser.role}`;
    if (currentUser.role === 'admin') $('#admin-settings').hidden = false;
  }
  loadManagementData();
}

$('#login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const values = Object.fromEntries(new FormData(event.target));
  const result = await api('/auth/login', { method: 'POST', body: JSON.stringify(values) });
  if (result.ok) { event.target.reset(); $('#login-error').textContent = ''; currentUser = result.user; showApp(); }
  else $('#login-error').textContent = result.error;
});
$('#logout-btn').addEventListener('click', async () => { await api('/auth/logout', { method: 'POST' }); showLogin(); });

for (const button of document.querySelectorAll('nav button')) button.addEventListener('click', () => {
  document.querySelectorAll('nav button').forEach((item) => item.classList.toggle('active', item === button));
  document.querySelectorAll('.view').forEach((item) => { item.hidden = item.id !== `${button.dataset.view}-view`; });
  if (button.dataset.view !== 'migrate') loadManagementData();
});

function readForm(form) {
  const data = Object.fromEntries(new FormData(form));
  return { ...data, port: data.port || 3306, ssl: form.querySelector('[name="ssl"]')?.checked || false };
}

function readProfileConnection(form, prefix) {
  const values = new FormData(form);
  return {
    host: values.get(`${prefix}Host`),
    port: values.get(`${prefix}Port`) || 3306,
    user: values.get(`${prefix}User`),
    password: values.get(`${prefix}Password`),
    database: values.get(`${prefix}Database`),
    ssl: form.elements[`${prefix}Ssl`].checked,
  };
}

function writeFormConnection(form, connection) {
  form.elements.host.value = connection.host;
  form.elements.port.value = connection.port;
  form.elements.user.value = connection.user;
  form.elements.password.value = connection.password;
  form.elements.database.value = connection.database;
  form.elements.ssl.checked = Boolean(connection.ssl);
}

function resetMigrationTests() {
  tested.source = false;
  tested.target = false;
  $('#migrate-btn').disabled = true;
  $('#source-status').textContent = '';
  $('#source-status').className = 'status';
  $('#target-status').textContent = '';
  $('#target-status').className = 'status';
}

function clearLoadedProfile() {
  if (!loadedProfileId) return;
  loadedProfileId = null;
  $('#migration-profile').value = '';
  resetMigrationTests();
}

for (const form of [$('#source-form'), $('#target-form')]) {
  for (const input of form.querySelectorAll('input')) input.addEventListener('input', clearLoadedProfile);
  form.elements.ssl.addEventListener('change', clearLoadedProfile);
}

for (const button of document.querySelectorAll('.test-btn')) button.addEventListener('click', async () => {
  const which = button.dataset.target;
  const form = which === 'source' ? $('#source-form') : $('#target-form');
  const status = $(`#${which}-status`);
  status.textContent = 'Testing…';
  status.className = 'status';
  const result = loadedProfileId
    ? await api(`/profiles/${loadedProfileId}/test`, { method: 'POST', body: JSON.stringify({ role: which }) })
    : await api('/test-connection', { method: 'POST', body: JSON.stringify(readForm(form)) });
  tested[which] = Boolean(result.ok);
  status.textContent = result.ok ? `Connected (${result.tableCount} tables)` : result.error;
  status.className = `status ${result.ok ? 'ok' : 'error'}`;
  $('#migrate-btn').disabled = !(tested.source && tested.target);
  if (result.ok) showToast(`${which} connection tested successfully.`, 'success');
  else showToast(`${which} connection test failed: ${result.error}`, 'error');
});

$('#migration-profile').addEventListener('change', () => {
  $('#load-profile-btn').disabled = !$('#migration-profile').value;
});

$('#load-profile-btn').addEventListener('click', () => {
  const profileId = Number($('#migration-profile').value);
  const profile = profiles.find((item) => item.id === profileId);
  if (!profile?.target) return;
  writeFormConnection($('#source-form'), profile.source);
  writeFormConnection($('#target-form'), profile.target);
  loadedProfileId = profile.id;
  resetMigrationTests();
  $('#source-status').textContent = 'Profile loaded. Test the saved Source connection again.';
  $('#target-status').textContent = 'Profile loaded. Test the saved Target connection again.';
});

$('#migrate-btn').addEventListener('click', async () => {
  $('#progress-section').hidden = false;
  $('#result-section').hidden = true;
  $('#queue-status').hidden = true;
  $('#queue-status').textContent = '';
  $('#log-output').textContent = '';
  $('#cancel-btn').hidden = false;
  const body = loadedProfileId
    ? { profileId: loadedProfileId }
    : { source: readForm($('#source-form')), target: readForm($('#target-form')) };
  const result = await api('/migrate', { method: 'POST', body: JSON.stringify(body) });
  if (!result.ok) {
    appendLog(`Failed to start migration: ${result.error}`);
    $('#cancel-btn').hidden = true;
    showToast(`Migration failed to start: ${result.error}`, 'error');
    return;
  }

  showToast('Migration started.', 'info');
  // Store jobId for potential cancellation and reconnect
  window.currentJobId = result.jobId;
  window.lastReceivedSequenceNumber = -1;

  connectWebSocket(result.jobId);
});

/**
 * Connect WebSocket with reconnect logic on disconnect.
 * Fetches missed logs on reconnect (exponential backoff, max 5 attempts).
 */
async function connectWebSocket(jobId, retryCount = 0) {
  const socket = new WebSocket(`${location.origin.replace('http', 'ws')}/ws?jobId=${jobId}`);
  let isIntentionallyClosed = false;
  
  socket.onopen = async () => {
    // On reconnect, fetch missed logs if we've received logs before
    if (window.lastReceivedSequenceNumber >= 0) {
      try {
        const fromSeq = window.lastReceivedSequenceNumber + 1;
        const logResult = await api(`/migrate/${jobId}/logs?from=${fromSeq}`);
        if (logResult.ok) {
          appendLog(`--- Reconnected: fetching ${logResult.count} missed logs ---`);
          for (const log of logResult.logs) {
            appendLog(log.message);
            window.lastReceivedSequenceNumber = log.sequenceNumber;
          }
        }
      } catch (err) {
        appendLog(`Failed to fetch missed logs: ${err.message}`);
      }
    } else {
      // First connection: fetch latest logs for context
      try {
        const logResult = await api(`/migrate/${jobId}/logs/latest?limit=50`);
        if (logResult.ok && logResult.count > 0) {
          appendLog(`--- Loading recent logs (${logResult.count} entries) ---`);
          for (const log of logResult.logs) {
            appendLog(log.message);
            window.lastReceivedSequenceNumber = log.sequenceNumber;
          }
        }
      } catch (err) {
        // Silent fail on first connect
      }
    }
  };
  
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.type === 'log') {
      appendLog(message.line);
      window.lastReceivedSequenceNumber = message.sequenceNumber ?? window.lastReceivedSequenceNumber;
    }
    if (message.type === 'status') appendLog(`--- status: ${message.status} ---`);
    if (message.type === 'queueUpdate') {
      const pos = message.queuePosition;
      const len = message.queueLength;
      const banner = $('#queue-status');
      if (pos > 0) {
        banner.hidden = false;
        banner.className = 'queue-banner';
        banner.textContent = `Waiting in queue: position ${pos + 1} of ${len}`;
      } else {
        banner.hidden = true;
        banner.className = 'queue-banner hidden';
      }
    }
    if (message.type === 'result') { 
      showResult(message); 
      isIntentionallyClosed = true;
      socket.close(); 
      $('#cancel-btn').hidden = true; 
    }
  };
  
  socket.onerror = () => {
    $('#cancel-btn').hidden = true;
  };
  
  socket.onclose = () => {
    if (isIntentionallyClosed) return;
    
    // Exponential backoff: 1s, 2s, 4s, 8s, 16s (max 5 attempts)
    if (retryCount < 5) {
      const delay = Math.pow(2, retryCount) * 1000;
      appendLog(`--- WebSocket disconnected, reconnecting in ${delay / 1000}s (attempt ${retryCount + 1}/5) ---`);
      setTimeout(() => {
        connectWebSocket(jobId, retryCount + 1);
      }, delay);
    } else {
      appendLog('--- WebSocket connection lost. Displaying logs from database. ---');
      // Load all logs from database as fallback
      (async () => {
        try {
          const logResult = await api(`/migrate/${jobId}/logs?from=0`);
          if (logResult.ok && logResult.count > 0) {
            const startSeq = window.lastReceivedSequenceNumber + 1;
            const missedLogs = logResult.logs.filter(log => log.sequenceNumber >= startSeq);
            if (missedLogs.length > 0) {
              appendLog(`--- Fetched ${missedLogs.length} additional logs from database ---`);
              for (const log of missedLogs) {
                appendLog(log.message);
                window.lastReceivedSequenceNumber = log.sequenceNumber;
              }
            }
          }
        } catch (err) {
          // Silent fail
        }
      })();
    }
  };
}

function appendLog(line) { const log = $('#log-output'); log.textContent += `${line}\n`; log.scrollTop = log.scrollHeight; }

/**
 * Cancel the currently running migration by sending a POST request to the cancel endpoint.
 */
$('#cancel-btn').addEventListener('click', async () => {
  if (!window.currentJobId) return;
  const result = await api(`/migrate/${window.currentJobId}/cancel`, { method: 'POST' });
  if (result.ok) {
    appendLog('Migration cancellation requested.');
  } else {
    appendLog(`Failed to cancel migration: ${result.error}`);
  }
  $('#cancel-btn').hidden = true;
});

function showResult({ ok, report, error }) {
  $('#progress-section').hidden = true;
  $('#result-section').hidden = false;
  const summary = $('#result-summary');
  summary.textContent = error || (ok ? 'Migration verified — all table row counts match.' : 'Migration completed but some row counts do not match.');
  summary.className = `result-banner ${ok ? 'ok' : 'bad'}`;
  const body = $('#result-table tbody');
  if (ok) showToast('Migration verified — all table row counts match.', 'success');
  else showToast(error || 'Migration completed but some row counts do not match.', error ? 'error' : 'warning');
  body.replaceChildren();
  for (const row of report?.rows || []) {
    const tr = document.createElement('tr');
    [row.table, row.sourceCount ?? '—', row.targetCount ?? '—', row.match ? 'Yes' : 'No'].forEach((value, index) => {
      const cell = document.createElement('td');
      cell.textContent = value;
      if (index === 3) cell.className = row.match ? 'match-yes' : 'match-no';
      tr.appendChild(cell);
    });
    body.appendChild(tr);
  }
}

$('#reset-btn').addEventListener('click', () => { $('#result-section').hidden = true; resetMigrationTests(); });

async function saveProfile(event) {
  event.preventDefault();
  const form = event.target;
  const isUpdate = Boolean(window.editingProfileId);
  const url = isUpdate ? `/profiles/${window.editingProfileId}` : '/profiles';
  const method = isUpdate ? 'PATCH' : 'POST';
  const result = await api(url, {
    method,
    body: JSON.stringify({
      name: form.elements.name.value,
      source: readProfileConnection(form, 'source'),
      target: readProfileConnection(form, 'target'),
    }),
  });
  if (result.ok) {
    showToast(isUpdate ? 'Profile updated.' : 'Profile saved.', 'success');
    form.reset();
    window.editingProfileId = null;
    await loadManagementData();
  } else {
    showToast(result.error || (isUpdate ? 'Failed to update profile.' : 'Failed to save profile.'), 'error');
  }
}

$('#profile-form').addEventListener('submit', saveProfile);

async function testFormConnection(prefix) {
  const form = $('#profile-form');
  const result = await api('/api/test-connection', {
    method: 'POST',
    body: JSON.stringify(readProfileConnection(form, prefix)),
  });
  if (result.ok) showToast(`${prefix} connection successful (${result.tableCount} tables).`, 'success');
  else showToast(`${prefix} connection test failed: ${result.error}`, 'error');
}

$('#test-source-connection-btn').addEventListener('click', () => testFormConnection('source'));
$('#test-target-connection-btn').addEventListener('click', () => testFormConnection('target'));

$('#save-migration-profile-btn').addEventListener('click', () => {
  const name = prompt('Profile name');
  if (!name?.trim()) return;
  const profileForm = $('#profile-form');
  profileForm.elements.name.value = name.trim();
  for (const [role, form] of [['source', $('#source-form')], ['target', $('#target-form')]]) {
    const connection = readForm(form);
    profileForm.elements[`${role}Host`].value = connection.host;
    profileForm.elements[`${role}Port`].value = connection.port;
    profileForm.elements[`${role}User`].value = connection.user;
    profileForm.elements[`${role}Password`].value = connection.password;
    profileForm.elements[`${role}Database`].value = connection.database;
    profileForm.elements[`${role}Ssl`].checked = connection.ssl;
  }
  document.querySelector('nav button[data-view="profiles"]').click();
  $('#profile-form').scrollIntoView({ behavior: 'smooth', block: 'start' });
  $('#profile-message').textContent = 'Review the copied connections, then save the paired profile.';
  $('#profile-message').className = 'status';
});

  $('#create-profile-empty-btn').addEventListener('click', () => {
    document.querySelector('nav button[data-view="profiles"]').click();
    $('#profile-form').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

$('#replication-target-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const values = Object.fromEntries(new FormData(event.target));
  const result = await api(`/replication/groups/${values.groupId}/targets`, {
    method: 'POST',
    body: JSON.stringify({ targetName: values.targetName, profileId: Number(values.profileId), priority: Number(values.priority) }),
  });
  const message = $('#replication-target-message');
  message.textContent = result.ok ? 'Replica target added.' : result.error;
  message.className = `status ${result.ok ? 'ok' : 'error'}`;
  if (result.ok) { event.target.reset(); await loadManagementData(); }
});

$('#profiles-export-btn').addEventListener('click', async () => {
  const response = await fetch('/api/settings/profiles/export', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': window.csrfToken }, body: JSON.stringify({}) });
  if (!response.ok) { const error = await response.json().catch(() => ({})); $('#profiles-portability-message').textContent = error.error || 'Profile export failed.'; return; }
  const blob = await response.blob();
  const link = document.createElement('a'); link.href = URL.createObjectURL(blob); link.download = 'dbhopper-profiles.json'; link.click(); URL.revokeObjectURL(link.href);
  $('#profiles-portability-message').textContent = 'Profiles exported.';
});

$('#profiles-import-btn').addEventListener('click', async () => {
  const file = $('#profiles-import-file').files[0];
  if (!file) return;
  try {
    const exportData = JSON.parse(await file.text());
    const result = await api('/settings/profiles/import', { method: 'POST', body: JSON.stringify({ exportData }) });
    const message = $('#profiles-portability-message');
    message.textContent = result.ok ? `Imported ${result.imported} profiles.` : result.error;
    message.className = `status ${result.ok ? 'ok' : 'error'}`;
    if (result.ok) await loadManagementData();
  } catch (error) {
    $('#profiles-portability-message').textContent = `Import failed: ${error.message}`;
  }
});

$('#test-discord-alert-btn').addEventListener('click', async () => {
  const message = $('#discord-alert-message');
  message.textContent = 'Sending…';
  const result = await api('/replication/alerts/test-discord', { method: 'POST', body: '{}' });
  message.textContent = result.ok ? 'Discord alert sent.' : result.error;
  message.className = `status ${result.ok ? 'ok' : 'error'}`;
});

$('#replication-group-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const result = await api('/replication/groups', { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(event.target))) });
  const message = $('#replication-group-message');
  message.textContent = result.ok ? 'Replication group created.' : result.error;
  message.className = `status ${result.ok ? 'ok' : 'error'}`;
  if (result.ok) { event.target.reset(); await loadManagementData(); }
});

let backupSchedules = [];
let backupRuns = [];
let editingScheduleId = null;
let runStatusFilter = 'all';
let runSearchQuery = '';
let activeBackupModal = null;
let activeModalOpener = null;
let restoreTargetBackupId = null;

const CRON_DESCRIPTIONS = {
  '0 2 * * *': 'Runs daily at 02:00.',
  '0 */6 * * *': 'Runs every 6 hours.',
  '0 * * * *': 'Runs every hour at minute 0.',
  '0 3 * * 0': 'Runs weekly on Sunday at 03:00.',
};

function describeCron(expr) {
  const trimmed = String(expr || '').trim();
  if (!trimmed) return 'Enter a 5-field cron expression.';
  if (CRON_DESCRIPTIONS[trimmed]) return CRON_DESCRIPTIONS[trimmed];
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return 'Cron expression should have 5 fields (min hour day month weekday).';
  return 'Custom cron schedule.';
}

function updateCronPreview() {
  const input = $('#schedule-cron');
  const preview = $('#cron-preview');
  if (!input || !preview) return;
  const val = input.value.trim();
  preview.innerHTML = `<code>${escapeHtml(val || '* * * * *')}</code> — ${escapeHtml(describeCron(val))}`;
  document.querySelectorAll('.cron-chip').forEach((chip) => {
    chip.classList.toggle('active', chip.dataset.cron === val);
  });
}

function setFieldError(inputId, errorId, message) {
  const input = $(`#${inputId}`);
  const err = $(`#${errorId}`);
  if (!input || !err) return;
  if (message) {
    input.classList.add('input-invalid');
    input.setAttribute('aria-invalid', 'true');
    err.textContent = message;
    err.hidden = false;
  } else {
    input.classList.remove('input-invalid');
    input.removeAttribute('aria-invalid');
    err.textContent = '';
    err.hidden = true;
  }
}

function validateScheduleField(fieldName, onSubmit = false) {
  const form = $('#schedule-form');
  if (!form) return true;
  if (fieldName === 'name') {
    const val = form.elements.name.value.trim();
    if (!onSubmit && !val) return true;
    if (!val) { setFieldError('schedule-name', 'schedule-name-error', 'Enter a schedule name.'); return false; }
    if (val.length > 120) { setFieldError('schedule-name', 'schedule-name-error', 'Name must be 120 characters or fewer.'); return false; }
    setFieldError('schedule-name', 'schedule-name-error', '');
    return true;
  }
  if (fieldName === 'cronExpression') {
    const val = form.elements.cronExpression.value.trim();
    if (!onSubmit && !val) return true;
    if (!val || val.split(/\s+/).length !== 5) {
      setFieldError('schedule-cron', 'schedule-cron-error', 'Enter a valid 5-field cron expression (e.g. 0 2 * * *).');
      return false;
    }
    setFieldError('schedule-cron', 'schedule-cron-error', '');
    return true;
  }
  if (fieldName === 'retentionDays') {
    const raw = form.elements.retentionDays.value;
    if (!onSubmit && raw === '') return true;
    const num = Number(raw);
    if (!Number.isInteger(num) || num < 1 || num > 3650) {
      setFieldError('schedule-retention', 'schedule-retention-error', 'Retention must be a whole number between 1 and 3650.');
      return false;
    }
    setFieldError('schedule-retention', 'schedule-retention-error', '');
    return true;
  }
  return true;
}

function resetScheduleFormMode() {
  editingScheduleId = null;
  const form = $('#schedule-form');
  if (!form) return;
  form.reset();
  form.elements.cronExpression.value = '0 2 * * *';
  form.elements.retentionDays.value = '30';
  $('#schedule-form-title').textContent = 'Create backup schedule';
  $('#schedule-edit-badge').hidden = true;
  $('#schedule-submit-btn').textContent = 'Create schedule';
  $('#schedule-cancel-btn').hidden = true;
  setFieldError('schedule-name', 'schedule-name-error', '');
  setFieldError('schedule-cron', 'schedule-cron-error', '');
  setFieldError('schedule-retention', 'schedule-retention-error', '');
  updateCronPreview();
}

document.querySelectorAll('.cron-chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    const input = $('#schedule-cron');
    input.value = chip.dataset.cron;
    updateCronPreview();
    validateScheduleField('cronExpression', false);
  });
});

$('#schedule-cron')?.addEventListener('input', updateCronPreview);
$('#schedule-name')?.addEventListener('blur', () => validateScheduleField('name', false));
$('#schedule-cron')?.addEventListener('blur', () => validateScheduleField('cronExpression', false));
$('#schedule-retention')?.addEventListener('blur', () => validateScheduleField('retentionDays', false));
$('#schedule-cancel-btn')?.addEventListener('click', () => {
  resetScheduleFormMode();
  $('#schedule-message').textContent = '';
});
$('#backups-refresh-btn')?.addEventListener('click', () => loadManagementData());

document.querySelectorAll('.filter-pill[data-run-filter]').forEach((pill) => {
  pill.addEventListener('click', () => {
    runStatusFilter = pill.dataset.runFilter;
    document.querySelectorAll('.filter-pill[data-run-filter]').forEach((p) => {
      p.classList.toggle('active', p === pill);
    });
    renderRuns(backupRuns);
  });
});

$('#backup-runs-search')?.addEventListener('input', (event) => {
  runSearchQuery = event.target.value.trim().toLowerCase();
  renderRuns(backupRuns);
});

$('#schedule-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  const message = $('#schedule-message');
  const submitBtn = $('#schedule-submit-btn');

  const validName = validateScheduleField('name', true);
  const validCron = validateScheduleField('cronExpression', true);
  const validRetention = validateScheduleField('retentionDays', true);
  if (!validName || !validCron || !validRetention) {
    message.textContent = 'Fix the highlighted fields before saving.';
    message.className = 'status error';
    return;
  }

  const payload = Object.fromEntries(new FormData(form));
  submitBtn.disabled = true;
  submitBtn.textContent = editingScheduleId ? 'Saving…' : 'Creating…';
  message.textContent = '';

  const isEdit = Boolean(editingScheduleId);
  const result = await api(isEdit ? `/backup-schedules/${editingScheduleId}` : '/backup-schedules', {
    method: isEdit ? 'PATCH' : 'POST',
    body: JSON.stringify(payload),
  });

  submitBtn.disabled = false;
  submitBtn.textContent = isEdit ? 'Save changes' : 'Create schedule';

  message.textContent = result.ok
    ? (isEdit ? 'Backup schedule updated.' : 'Backup schedule created.')
    : (result.error || 'Could not save backup schedule.');
  message.className = `status ${result.ok ? 'ok' : 'error'}`;

  if (result.ok) {
    showToast(isEdit ? 'Backup schedule updated.' : 'Backup schedule created.', 'success');
    resetScheduleFormMode();
    await loadManagementData();
  } else {
    showToast(result.error || 'Could not save backup schedule.', 'error');
  }
});

async function loadManagementData() {
  const [profileData, scheduleData, runData, statsData, replicationData, opsData, overviewData] = await Promise.all([api('/profiles'), api('/backup-schedules'), api('/backup-runs'), api('/settings/stats'), api('/replication/groups'), api('/replication/monitoring'), api('/settings/overview')]);
  if (profileData.ok) { profiles = profileData.profiles; renderProfiles(); renderReplicationProfiles(); }
  if (scheduleData.ok) renderSchedules(scheduleData.schedules);
  if (runData.ok) renderRuns(runData.runs);
  if (replicationData.ok) renderReplicationGroups(replicationData.groups);
  if (opsData.ok) renderOperationalMonitoring(opsData);
  else renderOperationalMonitoring(null);
  if (statsData.success) renderSettingsStats(statsData.stats);
  else renderSettingsStats(null);
  if (overviewData.ok) renderSettingsOverview(overviewData);
  else renderSettingsOverview(null);
}

function renderOperationalMonitoring(data) {
  const replicaList = $('#replication-health-list');
  const backupList = $('#backup-health-list');
  const alertsList = $('#ops-alerts-list');
  replicaList.replaceChildren();
  backupList.replaceChildren();
  alertsList.replaceChildren();
  if (!data) {
    replicaList.textContent = 'Monitoring data unavailable.';
    backupList.textContent = 'Monitoring data unavailable.';
    alertsList.textContent = 'Monitoring data unavailable.';
    return;
  }
  const alerts = [];
  if (!data.targets.length) replicaList.textContent = 'No replica targets configured.';
  for (const target of data.targets) {
    const status = target.healthStatus || 'unknown';
    replicaList.append(card(`${target.groupName} / ${target.targetName} — ${status} — lag ${target.lagSeconds ?? 'unknown'}s — latest job ${target.latestJobStatus || 'none'}`));
    if (status === 'failed' || status === 'degraded') alerts.push(`Replica ${target.targetName}: ${target.lastError || status}`);
    if (target.enabled && !target.latestJobAt) alerts.push(`Replica ${target.targetName}: no replication job has run`);
  }
  if (!data.backupDestinations.length) backupList.textContent = 'No backup destinations configured.';
  for (const destination of data.backupDestinations) {
    backupList.append(card(`${destination.name} (${destination.type}) — ${destination.latestStatus || 'no runs'}${destination.lastError ? ` — ${destination.lastError}` : ''}`));
    if (destination.enabled && destination.latestStatus === 'failed') alerts.push(`Backup destination ${destination.name}: ${destination.lastError || 'latest upload failed'}`);
  }
  for (const run of data.backupRuns) {
    if (run.status === 'failed') alerts.push(`Backup run ${run.id} failed`);
  }
  if (!alerts.length) alertsList.textContent = 'No current operational alerts.';
  else for (const alert of alerts) alertsList.append(card(alert));
}

function renderReplicationProfiles() {
  const sourceSelect = $('#replication-source-profile');
  const targetSelect = $('#replication-target-profile');
  sourceSelect.replaceChildren();
  targetSelect.replaceChildren();
  for (const profile of profiles) {
    const label = `${profile.name} — ${formatConnection(profile.source)}`;
    sourceSelect.append(new Option(label, profile.id));
    targetSelect.append(new Option(label, profile.id));
  }
  if (!profiles.length) {
    sourceSelect.append(new Option('Create a profile first', ''));
    targetSelect.append(new Option('Create a profile first', ''));
  }
}

function renderReplicationGroups(groups) {
  const list = $('#replication-groups-list');
  list.replaceChildren();
  if (!groups.length) return void (list.textContent = 'No replication groups yet.');
  for (const group of groups) {
    const item = card(`${group.name} — source profile ${group.source_profile_id} — ${group.mode}`);
    item.append(action('Add target', () => {
      const form = $('#replication-target-form');
      form.hidden = false;
      form.elements.groupId.value = group.id;
      $('#replication-target-message').textContent = '';
      $('#replication-target-profile').focus();
    }));
    if (!group.targets.length) item.append(action('Delete group', async () => {
      if (confirm(`Delete ${group.name}?`)) { await api(`/replication/groups/${group.id}`, { method: 'DELETE' }); await loadManagementData(); }
    }));
    for (const target of group.targets) {
      const detail = document.createElement('p');
      const profile = profiles.find((entry) => entry.id === target.profile_id);
      detail.textContent = `Replica: ${target.target_name} — ${profile ? formatConnection(profile.source) : 'profile unavailable'} — ${target.health?.status || 'unknown'}`;
      const runButton = action('Run initial/full copy', async () => {
        const result = await api(`/replication/groups/${group.id}/targets/${target.id}/preflight`, { method: 'POST', body: '{}' });
        let confirmReplace = false;
        if (!result.ok) {
          if (!result.warning || !confirm(`${result.warning} Replace target contents?`)) {
            alert(result.error || result.warning || 'Replica preflight failed.');
            return;
          }
          confirmReplace = true;
        }
        const started = await api(`/replication/groups/${group.id}/targets/${target.id}/run`, {
          method: 'POST',
          body: JSON.stringify({ type: target.health?.status === 'healthy' ? 'full' : 'initial', confirmReplace }),
        });
        alert(started.ok ? `Replica run completed. Verification: ${started.verification?.targetTableCount ?? 'n/a'} tables.` : started.error);
        await loadManagementData();
      });
      const removeButton = action('Remove target', async () => {
        if (confirm(`Remove replica target ${target.target_name}?`)) {
          const result = await api(`/replication/targets/${target.id}`, { method: 'DELETE' });
          if (!result.ok) alert(result.error);
          await loadManagementData();
        }
      });
      item.append(detail, runButton, removeButton);
    }
    list.append(item);
  }
}

function renderProfiles() {
  const list = $('#profiles-list');
  const backupSelect = $('#schedule-profile');
  const migrationSelect = $('#migration-profile');
  const emptyState = $('#profiles-empty');
  const selectedMigrationProfile = migrationSelect.value;
  list.replaceChildren();
  backupSelect.replaceChildren();
  migrationSelect.replaceChildren(new Option('Choose a saved source + target pair', ''));

  if (!profiles.length) {
    emptyState.hidden = false;
    backupSelect.append(new Option('Create a profile first', ''));
    $('#load-profile-btn').disabled = true;
    return;
  }

  emptyState.hidden = true;
  for (const profile of profiles) {
    backupSelect.append(new Option(`${profile.name} (Source)`, profile.id));
    if (profile.target) migrationSelect.append(new Option(profile.name, profile.id));

    const source = formatConnection(profile.source);
    const target = profile.target ? formatConnection(profile.target) : 'No target';
    const item = document.createElement('div');
    item.className = 'profile-card';

    const header = document.createElement('div');
    header.className = 'profile-card-header';
    const name = document.createElement('div');
    name.className = 'profile-card-name';
    name.textContent = profile.name;
    const status = document.createElement('span');
    status.className = 'status-badge';
    status.textContent = profile.target ? 'Configured' : 'Source only';
    status.className = `status-badge ${profile.target ? 'healthy' : 'degraded'}`;
    header.append(name, status);

    const meta = document.createElement('div');
    meta.className = 'profile-card-meta';
    meta.textContent = `ID ${profile.id}`;

    const conn = document.createElement('div');
    conn.className = `profile-connection ${profile.target ? '' : 'single'}`;
    conn.innerHTML = `
      <div><div class="label">Source</div><div class="value">${escapeHtml(source)}</div></div>
      <div><div class="label">Target</div><div class="value">${escapeHtml(target)}</div></div>
    `;

    const actions = document.createElement('div');
    actions.className = 'profile-actions-group';
    actions.append(
      makeButton('Test Source', 'secondary', () => testSavedProfile(profile, 'source')),
      makeButton('Test Target', 'secondary', () => testSavedProfile(profile, 'target')),
      makeButton('Edit', 'secondary', () => loadProfileIntoForm(profile)),
      makeButton('Delete', 'destructive', async () => {
        if (!confirm(`Delete profile "${escapeHtml(profile.name)}"?`)) return;
        const result = await api(`/profiles/${profile.id}`, { method: 'DELETE' });
        if (result.ok) {
          showToast(`Profile "${escapeHtml(profile.name)}" deleted.`, 'success');
          if (loadedProfileId === profile.id) { loadedProfileId = null; resetMigrationTests(); }
          await loadManagementData();
        } else {
          showToast(result.error || 'Failed to delete profile.', 'error');
        }
      }),
    );

    item.append(header, meta, conn, actions);
    list.append(item);
  }

  if (selectedMigrationProfile && profiles.some((profile) => String(profile.id) === selectedMigrationProfile && profile.target)) migrationSelect.value = selectedMigrationProfile;
  if (loadedProfileId && !profiles.some((profile) => profile.id === loadedProfileId && profile.target)) { loadedProfileId = null; resetMigrationTests(); }
  $('#load-profile-btn').disabled = !migrationSelect.value;
}

function loadProfileIntoForm(profile) {
  const form = $('#profile-form');
  form.elements.name.value = profile.name;
  form.elements.sourceHost.value = profile.source.host;
  form.elements.sourcePort.value = profile.source.port;
  form.elements.sourceUser.value = profile.source.user;
  form.elements.sourcePassword.value = profile.source.password || '';
  form.elements.sourceDatabase.value = profile.source.database;
  form.elements.sourceSsl.checked = Boolean(profile.source.ssl);
  form.elements.targetHost.value = profile.target ? profile.target.host : '';
  form.elements.targetPort.value = profile.target ? profile.target.port : '3306';
  form.elements.targetUser.value = profile.target ? profile.target.user : '';
  form.elements.targetPassword.value = profile.target ? profile.target.password || '' : '';
  form.elements.targetDatabase.value = profile.target ? profile.target.database : '';
  form.elements.targetSsl.checked = Boolean(profile.target?.ssl);
  window.editingProfileId = profile.id;
  form.scrollIntoView({ behavior: 'smooth', block: 'start' });
  showToast('Loaded profile into form. Edit and save to update.', 'info');
}

async function testSavedProfile(profile, role) {
  if (role === 'target' && !profile.target) return alert('This legacy profile has no Target connection. It can only be used as a backup source.');
  const result = await api(`/profiles/${profile.id}/test`, { method: 'POST', body: JSON.stringify({ role }) });
  alert(result.ok ? `${role === 'source' ? 'Source' : 'Target'} connection successful (${result.tableCount} tables).` : `Connection failed: ${result.error}`);
}

function formatConnection(connection) { return `${connection.host}:${connection.port}/${connection.database}`; }

function updateBackupsSummary(schedules, runs) {
  const activeCount = schedules.filter((s) => Number(s.enabled) !== 0).length;
  const completedCount = runs.filter((r) => r.status === 'completed').length;
  const failedCount = runs.filter((r) => r.status === 'failed').length;
  const totalBytes = runs.reduce((sum, r) => sum + (Number(r.sizeBytes) || 0), 0);

  const activeEl = $('#stat-active-schedules');
  const completedEl = $('#stat-completed-runs');
  const failedEl = $('#stat-failed-runs');
  const bytesEl = $('#stat-backup-bytes');

  if (activeEl) activeEl.textContent = `${activeCount} / ${schedules.length}`;
  if (completedEl) completedEl.textContent = String(completedCount);
  if (failedEl) {
    failedEl.textContent = String(failedCount);
    failedEl.className = `stat-value ${failedCount > 0 ? 'bad' : ''}`;
  }
  if (bytesEl) bytesEl.textContent = formatBytes(totalBytes);
}

function loadScheduleIntoForm(schedule) {
  editingScheduleId = schedule.id;
  const form = $('#schedule-form');
  form.elements.name.value = schedule.name;
  form.elements.profileId.value = String(schedule.profileId);
  form.elements.cronExpression.value = schedule.cronExpression;
  form.elements.retentionDays.value = String(schedule.retentionDays);
  $('#schedule-form-title').textContent = `Edit schedule: ${schedule.name}`;
  $('#schedule-edit-badge').hidden = false;
  $('#schedule-submit-btn').textContent = 'Save changes';
  $('#schedule-cancel-btn').hidden = false;
  $('#schedule-message').textContent = '';
  setFieldError('schedule-name', 'schedule-name-error', '');
  setFieldError('schedule-cron', 'schedule-cron-error', '');
  setFieldError('schedule-retention', 'schedule-retention-error', '');
  updateCronPreview();
  form.scrollIntoView({ behavior: 'smooth', block: 'start' });
  form.elements.name.focus();
}

function renderSchedules(schedules) {
  backupSchedules = schedules || [];
  updateBackupsSummary(backupSchedules, backupRuns);

  const list = $('#schedules-list');
  const empty = $('#schedules-empty');
  const countPill = $('#schedules-count');
  list.replaceChildren();
  if (countPill) countPill.textContent = `${backupSchedules.length} ${backupSchedules.length === 1 ? 'schedule' : 'schedules'}`;

  if (!backupSchedules.length) {
    if (empty) empty.hidden = false;
    return;
  }
  if (empty) empty.hidden = true;

  for (const schedule of backupSchedules) {
    const isEnabled = Number(schedule.enabled) !== 0;
    const cardEl = document.createElement('article');
    cardEl.className = 'backup-card';

    const header = document.createElement('div');
    header.className = 'backup-card-header';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'backup-card-title-wrap';
    const title = document.createElement('span');
    title.className = 'backup-card-title';
    title.textContent = schedule.name;
    const idBadge = document.createElement('span');
    idBadge.className = 'backup-card-id';
    idBadge.textContent = `#${schedule.id}`;
    titleWrap.append(title, idBadge);

    const badge = document.createElement('span');
    badge.className = `status-badge ${isEnabled ? 'healthy' : 'degraded'}`;
    badge.textContent = isEnabled ? 'Active' : 'Paused';
    header.append(titleWrap, badge);

    const meta = document.createElement('div');
    meta.className = 'backup-meta-grid';
    meta.innerHTML = `
      <div class="backup-meta-item">
        <span class="backup-meta-label">Source profile</span>
        <span class="backup-meta-value">${escapeHtml(schedule.profileName)}</span>
      </div>
      <div class="backup-meta-item">
        <span class="backup-meta-label">Schedule</span>
        <span class="backup-meta-value mono" title="${escapeHtml(describeCron(schedule.cronExpression))}">${escapeHtml(schedule.cronExpression)}</span>
      </div>
      <div class="backup-meta-item">
        <span class="backup-meta-label">Retention</span>
        <span class="backup-meta-value">${escapeHtml(String(schedule.retentionDays))} days</span>
      </div>
    `;

    const actions = document.createElement('div');
    actions.className = 'backup-card-actions';

    const runBtn = makeButton('Run now', 'primary', async () => {
      runBtn.disabled = true;
      runBtn.textContent = 'Running…';
      const result = await api(`/backup-schedules/${schedule.id}/run`, { method: 'POST' });
      runBtn.disabled = false;
      runBtn.textContent = 'Run now';
      if (result.ok) {
        showToast(`Backup "${schedule.name}" completed.`, 'success');
      } else {
        showToast(result.error || 'Backup failed.', 'error');
      }
      await loadManagementData();
    });

    const toggleBtn = makeButton(isEnabled ? 'Pause' : 'Enable', 'secondary', async () => {
      toggleBtn.disabled = true;
      const result = await api(`/backup-schedules/${schedule.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: !isEnabled }),
      });
      toggleBtn.disabled = false;
      if (result.ok) {
        showToast(`Schedule "${schedule.name}" ${isEnabled ? 'paused' : 'enabled'}.`, 'success');
        await loadManagementData();
      } else {
        showToast(result.error || 'Could not update schedule.', 'error');
      }
    });

    const editBtn = makeButton('Edit', 'secondary', () => loadScheduleIntoForm(schedule));

    const deleteBtn = makeButton('Delete', 'destructive', async () => {
      if (!confirm(`Delete backup schedule "${schedule.name}"?`)) return;
      const result = await api(`/backup-schedules/${schedule.id}`, { method: 'DELETE' });
      if (result.ok) {
        showToast(`Schedule "${schedule.name}" deleted.`, 'success');
        if (editingScheduleId === schedule.id) resetScheduleFormMode();
        await loadManagementData();
      } else {
        showToast(result.error || 'Failed to delete schedule.', 'error');
      }
    });

    actions.append(runBtn, toggleBtn, editBtn, deleteBtn);
    cardEl.append(header, meta, actions);
    list.append(cardEl);
  }
}

function formatDuration(startedAt, finishedAt) {
  if (!startedAt || !finishedAt) return '—';
  const start = new Date(`${startedAt}Z`).getTime();
  const end = new Date(`${finishedAt}Z`).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '—';
  const secs = Math.round((end - start) / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  return `${mins}m ${secs % 60}s`;
}

function renderRuns(runs) {
  backupRuns = runs || [];
  updateBackupsSummary(backupSchedules, backupRuns);

  const list = $('#runs-list');
  const empty = $('#runs-empty');
  const emptyText = $('#runs-empty-text');
  const countPill = $('#runs-count');
  list.replaceChildren();

  const filtered = backupRuns.filter((run) => {
    if (runStatusFilter !== 'all' && run.status !== runStatusFilter) return false;
    if (runSearchQuery) {
      const hay = `${run.profileName || ''} #${run.id} ${run.id}`.toLowerCase();
      if (!hay.includes(runSearchQuery)) return false;
    }
    return true;
  });

  if (countPill) {
    countPill.textContent = filtered.length === backupRuns.length
      ? `${backupRuns.length} ${backupRuns.length === 1 ? 'run' : 'runs'}`
      : `${filtered.length} of ${backupRuns.length} runs`;
  }

  if (!filtered.length) {
    if (empty) {
      empty.hidden = false;
      if (emptyText) {
        emptyText.textContent = backupRuns.length
          ? 'No backup runs match the current filter.'
          : 'No backups have run yet.';
      }
    }
    return;
  }
  if (empty) empty.hidden = true;

  for (const run of filtered) {
    const cardEl = document.createElement('article');
    cardEl.className = 'backup-card';

    const statusClass = run.status === 'completed' ? 'healthy' : run.status === 'failed' ? 'failed' : 'degraded';
    const startedText = run.startedAt ? new Date(`${run.startedAt}Z`).toLocaleString() : '—';
    const durationText = formatDuration(run.startedAt, run.finishedAt);
    const sizeText = run.sizeBytes ? formatBytes(run.sizeBytes) : '—';

    const header = document.createElement('div');
    header.className = 'backup-card-header';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'backup-card-title-wrap';
    const title = document.createElement('span');
    title.className = 'backup-card-title';
    title.textContent = run.profileName || 'Unknown profile';
    const idBadge = document.createElement('span');
    idBadge.className = 'backup-card-id';
    idBadge.textContent = `Run #${run.id}`;
    titleWrap.append(title, idBadge);

    const badge = document.createElement('span');
    badge.className = `status-badge ${statusClass}`;
    badge.textContent = run.status;
    header.append(titleWrap, badge);

    const meta = document.createElement('div');
    meta.className = 'backup-meta-grid';
    meta.innerHTML = `
      <div class="backup-meta-item">
        <span class="backup-meta-label">Started</span>
        <span class="backup-meta-value">${escapeHtml(startedText)}</span>
      </div>
      <div class="backup-meta-item">
        <span class="backup-meta-label">Duration</span>
        <span class="backup-meta-value mono">${escapeHtml(durationText)}</span>
      </div>
      <div class="backup-meta-item">
        <span class="backup-meta-label">Archive size</span>
        <span class="backup-meta-value mono">${escapeHtml(sizeText)}</span>
      </div>
    `;

    const actions = document.createElement('div');
    actions.className = 'backup-card-actions';

    if (run.status === 'completed' && run.filePath) {
      actions.append(
        makeButton('Download', 'primary', () => downloadBackup(run.id)),
        makeButton('Restore', 'secondary', (e) => openRestoreModal(run, e.currentTarget)),
        makeButton('Info', 'secondary', (e) => showBackupInfo(run.id, e.currentTarget)),
        makeButton('History', 'secondary', (e) => showDownloadHistory(run.id, e.currentTarget)),
      );
    }
    actions.append(makeButton('View log', 'secondary', (e) => showBackupLog(run, e.currentTarget)));

    cardEl.append(header, meta, actions);
    list.append(cardEl);
  }
}

function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return Math.round(bytes / Math.pow(k, i) * 100) / 100 + ' ' + sizes[i];
}

// Stats cards are now rendered by renderSettingsOverview (settings overview endpoint).
// Kept as a no-op shim so existing call sites remain valid.
function renderSettingsStats() {}

function showToast(message, type = 'info') {
  const container = $('#toast-container');
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  const icons = { success: '✓', error: '✕', warning: '!', info: 'i' };
  toast.innerHTML = `<span class="toast-icon">${icons[type] || icons.info}</span><span class="toast-message">${escapeHtml(message)}</span><button class="toast-close" aria-label="Dismiss">&times;</button>`;
  container.appendChild(toast);
  toast.querySelector('.toast-close').addEventListener('click', () => toast.remove());
  setTimeout(() => toast.remove(), 5000);
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

function renderSettingsOverview(data) {
  const statsContainer = $('#settings-stats');
  statsContainer.replaceChildren();
  const usersList = $('#users-list');
  usersList.replaceChildren();

  if (!data) {
    statsContainer.appendChild(Object.assign(document.createElement('p'), { className: 'hint', textContent: 'Stats unavailable' }));
    usersList.appendChild(Object.assign(document.createElement('tr'), {
      innerHTML: '<td colspan="6" class="empty-placeholder">User data unavailable.</td>',
    }));
    return;
  }

  const { storage, database, users } = data;

  const stats = [
    { label: 'Backup files', value: String(storage?.backupFileCount ?? 0), type: 'muted' },
    { label: 'Database size', value: formatBytes(storage?.databaseTotalBytes ?? 0), type: 'muted' },
    { label: 'Backup storage', value: formatBytes(storage?.backupBytes ?? 0), type: 'muted' },
    { label: 'Users', value: String(database?.counts?.users ?? 0), type: 'muted' },
    { label: 'Connection profiles', value: String(database?.counts?.connectionProfiles ?? 0), type: 'muted' },
    { label: 'Backup schedules', value: String(database?.counts?.backupSchedules ?? 0), type: 'muted' },
  ];

  for (const stat of stats) {
    const card = document.createElement('div');
    card.className = 'stat-card';
    card.appendChild(Object.assign(document.createElement('div'), { className: 'stat-label', textContent: stat.label }));
    const value = Object.assign(document.createElement('div'), { className: `stat-value ${stat.type}`, textContent: stat.value });
    card.appendChild(value);
    statsContainer.appendChild(card);
  }

  if (!users || !users.length) {
    usersList.appendChild(Object.assign(document.createElement('tr'), {
      innerHTML: '<td colspan="6" class="empty-placeholder">No users found.</td>',
    }));
    return;
  }

  const now = new Date();
  for (const user of users) {
    const tr = document.createElement('tr');
    const disabled = Boolean(user.disabled);
    const created = user.createdAt ? new Date(`${user.createdAt}Z`).toLocaleDateString() : '—';
    const updated = user.updatedAt ? new Date(`${user.updatedAt}Z`).toLocaleDateString() : '—';
    const isCurrent = currentUser && user.id === currentUser.id;
    tr.innerHTML = `
      <td>
        <div class="user-cell">
          <span class="user-name">${escapeHtml(user.username)}</span>
          ${isCurrent ? '<span style="font-size:10px;padding:1px 6px;border:1px solid var(--border);border-radius:6px;color:var(--muted);">You</span>' : ''}
        </div>
        <div class="user-meta">ID ${user.id}</div>
      </td>
      <td><span style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:var(--muted);">${escapeHtml(user.role)}</span></td>
      <td><span style="display:inline-flex;align-items:center;gap:6px;font-size:11px;font-weight:600;color:${disabled ? varCss('--bad') : varCss('--good')}">${disabled ? '● Disabled' : '● Active'}</span></td>
      <td>${created}</td>
      <td>${updated}</td>
      <td class="user-actions"></td>
    `;
    const actions = tr.querySelector('.user-actions');
    if (!disabled && !isCurrent) {
      actions.appendChild(makeButton('Disable', 'secondary', () => toggleUser(user.id, true)));
    } else if (disabled && !isCurrent) {
      actions.appendChild(makeButton('Enable', 'secondary', () => toggleUser(user.id, false)));
    }
    if (!isCurrent) {
      actions.appendChild(makeButton('Delete', 'destructive', () => deleteUser(user.id, user.username)));
    }
    usersList.appendChild(tr);
  }
}

function varCss(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#475569';
}

function makeButton(text, variant, handler) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = text;
  btn.className = `btn btn-${variant}`;
  btn.addEventListener('click', handler);
  return btn;
}

async function toggleUser(id, disable) {
  const result = await api(`/settings/users/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ disabled }),
  });
  if (result.ok) {
    showToast(`User ${disable ? 'disabled' : 'enabled'}.`, 'success');
    await loadManagementData();
  } else {
    showToast(result.error || 'Failed to update user.', 'error');
  }
}

async function deleteUser(id, username) {
  if (!confirm(`Delete user "${escapeHtml(username)}"? This cannot be undone.`)) return;
  const result = await api(`/settings/users/${id}`, { method: 'DELETE' });
  if (result.ok) {
    showToast(`User "${escapeHtml(username)}" deleted.`, 'success');
    await loadManagementData();
  } else {
    showToast(result.error || 'Failed to delete user.', 'error');
  }
}

$('#account-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  const message = $('#account-message');
  message.textContent = '';
  const result = await api('/settings/account', {
    method: 'PATCH',
    body: JSON.stringify({
      username: form.elements.username.value,
      currentPassword: form.elements.currentPassword.value,
      newPassword: form.elements.newPassword.value,
    }),
  });
  if (result.ok) {
    message.textContent = 'Account saved.';
    message.className = 'status ok';
    form.reset();
    currentUser = result.user;
    $('#current-role').textContent = `Role: ${currentUser.role}`;
    $('#current-role').className = `role-badge ${currentUser.role}`;
    showToast('Account updated.', 'success');
  } else {
    message.textContent = result.error || 'Failed to save account.';
    message.className = 'status error';
    showToast(result.error || 'Failed to save account.', 'error');
  }
});

$('#user-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  const message = $('#user-message');
  message.textContent = '';
  const result = await api('/settings/users', {
    method: 'POST',
    body: JSON.stringify({
      username: form.elements.username.value,
      role: form.elements.role.value,
      password: form.elements.password.value,
    }),
  });
  if (result.ok) {
    message.textContent = 'User created.';
    message.className = 'status ok';
    form.reset();
    showToast('User created.', 'success');
    await loadManagementData();
  } else {
    message.textContent = result.error || 'Failed to create user.';
    message.className = 'status error';
    showToast(result.error || 'Failed to create user.', 'error');
  }
});

function getFocusableElements(container) {
  return Array.from(container.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
    .filter((el) => !el.hidden && el.offsetParent !== null);
}

function openBackupModal(modalEl, openerEl) {
  if (!modalEl) return;
  activeBackupModal = modalEl;
  activeModalOpener = openerEl || document.activeElement;
  modalEl.hidden = false;
  const focusables = getFocusableElements(modalEl);
  if (focusables.length) focusables[0].focus();
}

function closeBackupModal(modalEl) {
  const target = modalEl || activeBackupModal;
  if (!target) return;
  target.hidden = true;
  if (activeModalOpener && typeof activeModalOpener.focus === 'function') {
    activeModalOpener.focus();
  }
  activeBackupModal = null;
  activeModalOpener = null;
}

document.addEventListener('click', (event) => {
  const closeId = event.target.closest('[data-close-modal]')?.dataset.closeModal;
  if (closeId) closeBackupModal($(`#${closeId}`));
});

document.addEventListener('keydown', (event) => {
  if (!activeBackupModal || activeBackupModal.hidden) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    closeBackupModal(activeBackupModal);
    return;
  }
  if (event.key === 'Tab') {
    const focusables = getFocusableElements(activeBackupModal);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }
});

async function downloadBackup(backupId) {
  try {
    const metadata = await api(`/backups/${backupId}/metadata`);
    if (!metadata.ok) {
      showToast(`Cannot download: ${metadata.error}`, 'error');
      return;
    }

    const link = document.createElement('a');
    link.href = `/api/backups/${backupId}/download`;
    link.download = `backup_${backupId}.sql.gz`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showToast(`Downloading backup #${backupId}…`, 'info');
  } catch (error) {
    showToast(`Download failed: ${error.message}`, 'error');
  }
}

function showBackupLog(run, opener) {
  const modal = $('#backup-detail-modal');
  const title = $('#backup-detail-title');
  const body = $('#backup-detail-body');
  const copyBtn = $('#backup-detail-copy-btn');
  const logText = run.logText || 'No log output recorded for this backup run.';

  title.textContent = `Backup #${run.id} — Execution log`;
  body.innerHTML = `<pre class="backup-log-pre">${escapeHtml(logText)}</pre>`;
  copyBtn.hidden = false;
  copyBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(logText);
      showToast('Log copied to clipboard.', 'success');
    } catch {
      showToast('Could not copy log to clipboard.', 'error');
    }
  };
  openBackupModal(modal, opener);
}

async function showBackupInfo(backupId, opener) {
  const modal = $('#backup-detail-modal');
  const title = $('#backup-detail-title');
  const body = $('#backup-detail-body');
  const copyBtn = $('#backup-detail-copy-btn');
  copyBtn.hidden = true;
  title.textContent = `Backup #${backupId} — Archive details`;
  body.innerHTML = '<p class="field-hint">Loading backup metadata…</p>';
  openBackupModal(modal, opener);

  try {
    const result = await api(`/backups/${backupId}/metadata`);
    if (!result.ok) {
      body.innerHTML = `<p class="status error">${escapeHtml(result.error || 'Failed to fetch backup info.')}</p>`;
      return;
    }

    const m = result.metadata;
    body.innerHTML = `
      <div class="backup-detail-grid">
        <div class="backup-meta-item"><span class="backup-meta-label">Profile</span><span class="backup-meta-value">${escapeHtml(m.profileName)}</span></div>
        <div class="backup-meta-item"><span class="backup-meta-label">Source database</span><span class="backup-meta-value mono">${escapeHtml(m.sourceHost)}/${escapeHtml(m.sourceDatabase)}</span></div>
        <div class="backup-meta-item"><span class="backup-meta-label">Status</span><span class="backup-meta-value">${escapeHtml(m.status)}</span></div>
        <div class="backup-meta-item"><span class="backup-meta-label">Downloadable</span><span class="backup-meta-value">${m.downloadable ? 'Yes' : 'No'}</span></div>
        <div class="backup-meta-item"><span class="backup-meta-label">Compressed size</span><span class="backup-meta-value mono">${escapeHtml(formatBytes(m.fileSize || 0))}</span></div>
        <div class="backup-meta-item"><span class="backup-meta-label">Compression ratio</span><span class="backup-meta-value mono">${escapeHtml(String(m.compressionRatio || '—'))}</span></div>
        <div class="backup-meta-item"><span class="backup-meta-label">Est. uncompressed</span><span class="backup-meta-value mono">${escapeHtml(formatBytes(m.estimatedUncompressed || 0))}</span></div>
        <div class="backup-meta-item"><span class="backup-meta-label">Created</span><span class="backup-meta-value">${escapeHtml(new Date(m.createdAt).toLocaleString())}</span></div>
        <div class="backup-meta-item"><span class="backup-meta-label">Finished</span><span class="backup-meta-value">${escapeHtml(m.finishedAt ? new Date(m.finishedAt).toLocaleString() : 'In progress')}</span></div>
      </div>
    `;
  } catch (error) {
    body.innerHTML = `<p class="status error">Failed to load backup info: ${escapeHtml(error.message)}</p>`;
  }
}

async function showDownloadHistory(backupId, opener) {
  const modal = $('#backup-detail-modal');
  const title = $('#backup-detail-title');
  const body = $('#backup-detail-body');
  const copyBtn = $('#backup-detail-copy-btn');
  copyBtn.hidden = true;
  title.textContent = `Backup #${backupId} — Download history`;
  body.innerHTML = '<p class="field-hint">Loading download history…</p>';
  openBackupModal(modal, opener);

  try {
    const result = await api(`/backups/${backupId}/download-history`);
    if (!result.ok) {
      body.innerHTML = `<p class="status error">${escapeHtml(result.error || 'Failed to fetch download history.')}</p>`;
      return;
    }

    if (!result.history || result.history.length === 0) {
      body.innerHTML = '<div class="empty-state-backups"><p>No downloads recorded yet for this backup.</p></div>';
      return;
    }

    const rows = result.history.map((d) => `
      <tr>
        <td>${escapeHtml(d.username)}</td>
        <td>${escapeHtml(new Date(d.downloadedAt).toLocaleString())}</td>
        <td class="mono">${escapeHtml(formatBytes(d.bytesDownloaded || 0))}</td>
        <td>${escapeHtml(String(d.statusCode))}</td>
      </tr>
    `).join('');

    body.innerHTML = `
      <p class="field-hint" style="margin-bottom: 12px;">${result.count} ${result.count === 1 ? 'download' : 'downloads'} recorded</p>
      <div class="backup-history-table-wrap">
        <table class="backup-history-table">
          <thead><tr><th>User</th><th>Downloaded</th><th>Bytes</th><th>Status</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  } catch (error) {
    body.innerHTML = `<p class="status error">Failed to load download history: ${escapeHtml(error.message)}</p>`;
  }
}

function openRestoreModal(run, opener) {
  restoreTargetBackupId = run.id;
  const modal = $('#backup-restore-modal');
  const select = $('#restore-target-profile');
  const summary = $('#backup-restore-summary');
  const message = $('#restore-message');
  const confirmCheckbox = $('#restore-confirm-target');
  const checksumCheckbox = $('#restore-require-checksum');
  const submitBtn = $('#restore-submit-btn');

  select.replaceChildren();
  for (const profile of profiles) {
    select.append(new Option(`${profile.name} (${formatConnection(profile.source)})`, profile.id));
  }
  if (!profiles.length) {
    select.append(new Option('No profiles available', ''));
    submitBtn.disabled = true;
  } else {
    select.value = String(run.profileId || profiles[0].id);
    submitBtn.disabled = false;
  }

  summary.textContent = `Restoring backup #${run.id} (${run.profileName}, ${formatBytes(run.sizeBytes || 0)}) into the selected profile's connection.`;
  confirmCheckbox.checked = false;
  checksumCheckbox.checked = true;
  message.textContent = '';
  message.className = 'status';
  openBackupModal(modal, opener);
}

$('#backup-restore-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!restoreTargetBackupId) return;
  const submitBtn = $('#restore-submit-btn');
  const message = $('#restore-message');
  const targetProfileId = Number($('#restore-target-profile').value);
  const confirmTarget = $('#restore-confirm-target').checked;
  const requireChecksum = $('#restore-require-checksum').checked;

  if (!confirmTarget) {
    message.textContent = 'Confirm that you understand the target database will be overwritten.';
    message.className = 'status error';
    return;
  }

  submitBtn.disabled = true;
  submitBtn.textContent = 'Restoring…';
  message.textContent = 'Restoring backup archive…';
  message.className = 'status';

  const result = await api(`/backups/${restoreTargetBackupId}/restore`, {
    method: 'POST',
    body: JSON.stringify({ targetProfileId, confirmTarget, requireChecksum }),
  });

  submitBtn.disabled = false;
  submitBtn.textContent = 'Restore backup';

  if (result.ok) {
    showToast(`Backup #${restoreTargetBackupId} restored successfully.`, 'success');
    closeBackupModal($('#backup-restore-modal'));
    await loadManagementData();
  } else {
    message.textContent = result.error || 'Restore failed.';
    message.className = 'status error';
    showToast(result.error || 'Restore failed.', 'error');
  }
});

function card(text) {
  const item = document.createElement('div');
  item.className = 'list-item';
  const label = document.createElement('span');
  label.textContent = text;
  item.append(label);
  return item;
}

function action(text, handler) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = text;
  button.addEventListener('click', handler);
  return button;
}

(async () => { 
  // Fetch CSRF token on app load before any state-changing requests
  await fetchCSRFToken();
  const result = await api('/auth/me'); 
  if (result.user) showApp(); 
  else showLogin(); 
})();

/**
 * Export api() helper globally for other scripts (e.g., sync.js).
 * This allows sync.js and other modules to use the global CSRF token management.
 */
window.api = api;
