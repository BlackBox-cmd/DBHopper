/**
 * Sync Schedule Management Frontend
 * Handles CRUD operations, UI state, and real-time job monitoring for database sync schedules.
 */

// ============================================================================
// API Client
// ============================================================================

class SyncAPI {
  /**
   * Constructor that accepts the global api() helper function for CSRF protection.
   * @param {Function} apiHelper - Global api() function from app.js that handles CSRF tokens
   */
  constructor(apiHelper) {
    this.apiHelper = apiHelper;
  }

  async createSchedule(data) {
    const result = await this.apiHelper('/sync/schedules', {
      method: 'POST',
      body: JSON.stringify(data)
    });
    if (!result.ok) throw new Error(result.error || 'Failed to create schedule');
    return result;
  }

  async getSchedules(filters = {}) {
    const params = new URLSearchParams(filters);
    const result = await this.apiHelper(`/sync/schedules?${params}`, {
      method: 'GET'
    });
    if (!result.ok) throw new Error('Failed to fetch schedules');
    return result;
  }

  async getSchedule(id) {
    const result = await this.apiHelper(`/sync/schedules/${id}`, {
      method: 'GET'
    });
    if (!result.ok) throw new Error('Failed to fetch schedule');
    return result;
  }

  async updateSchedule(id, data) {
    const result = await this.apiHelper(`/sync/schedules/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data)
    });
    if (!result.ok) throw new Error(result.error || 'Failed to update schedule');
    return result;
  }

  async deleteSchedule(id) {
    const result = await this.apiHelper(`/sync/schedules/${id}`, {
      method: 'DELETE'
    });
    if (!result.ok) throw new Error(result.error || 'Failed to delete schedule');
    return result;
  }

  async runSyncNow(id) {
    const result = await this.apiHelper(`/sync/schedules/${id}/run-now`, {
      method: 'POST',
      body: JSON.stringify({})
    });
    if (!result.ok) throw new Error(result.error || 'Failed to trigger sync');
    return result;
  }

  async cancelSync(jobId) {
    const result = await this.apiHelper(`/sync/jobs/${jobId}/cancel`, {
      method: 'POST',
      body: JSON.stringify({})
    });
    if (!result.ok) throw new Error(result.error || 'Failed to cancel sync');
    return result;
  }

  async getSyncLogs(jobId) {
    const result = await this.apiHelper(`/sync/jobs/${jobId}/logs`, {
      method: 'GET'
    });
    if (!result.ok) throw new Error('Failed to fetch logs');
    return result;
  }

  async getSyncHistory(scheduleId, limit = 50, offset = 0) {
    const params = new URLSearchParams({ limit, offset });
    const result = await this.apiHelper(`/sync/schedules/${scheduleId}/history?${params}`, {
      method: 'GET'
    });
    if (!result.ok) throw new Error('Failed to fetch history');
    return result;
  }

  async preflightCheck(profileId, syncType = 'incremental') {
    const result = await this.apiHelper('/sync/preflight', {
      method: 'POST',
      body: JSON.stringify({ profileId, syncType })
    });
    if (!result.ok) throw new Error(result.error || 'Pre-flight check failed');
    return result;
  }
}

// ============================================================================
// UI Manager
// ============================================================================

class SyncUI {
  /**
   * Constructor that accepts the global api() helper function.
   * @param {Function} apiHelper - Global api() function from app.js that handles CSRF tokens
   */
  constructor(apiHelper) {
    this.api = new SyncAPI(apiHelper);
    this.schedules = [];
    this.currentJob = null;
    this.profiles = [];
    this.showDisabled = false;
    this.jobUpdateInterval = null;
    this.initializeEventListeners();
  }

  initializeEventListeners() {
    // Safely attach listeners only if elements exist
    const attachListener = (id, event, handler) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener(event, handler);
    };

    const attachListeners = (selectors, event, handler) => {
      if (typeof selectors === 'string') {
        // Handle comma-separated selectors
        document.querySelectorAll(selectors).forEach(el => {
          el.addEventListener(event, handler);
        });
      } else if (Array.isArray(selectors)) {
        // Handle array of selectors
        selectors.forEach(selector => {
          document.querySelectorAll(selector).forEach(el => {
            el.addEventListener(event, handler);
          });
        });
      }
    };

    // Create Schedule
    attachListener('create-schedule-btn', 'click', () => this.showCreateModal());
    attachListener('create-schedule-empty-btn', 'click', () => this.showCreateModal());
    attachListener('create-schedule-form', 'submit', (e) => this.handleCreateSubmit(e));
    attachListener('create-preflight-btn', 'click', () => this.runPreflightCheck());

    // Edit Schedule
    attachListener('edit-schedule-form', 'submit', (e) => this.handleEditSubmit(e));

    // Delete Confirmation
    attachListener('delete-confirm-btn', 'click', () => this.confirmDelete());

    // Job Monitoring
    attachListener('job-cancel-btn', 'click', () => this.cancelCurrentJob());
    attachListener('job-logs-toggle', 'click', () => this.toggleLogsPanel());

    // Modal Close Buttons
    attachListeners(['.modal-close-btn', '.modal-close-btn-form', '.modal-overlay'], 'click', (e) => this.closeModal(e));

    // Filter
    attachListener('show-disabled-schedules', 'change', (e) => {
      this.showDisabled = e.target.checked;
      this.loadSchedules();
    });

    // Frequency Presets
    attachListeners('.preset-btn', 'click', (e) => this.setFrequencyPreset(e));
  }

  async initialize() {
    await this.loadProfiles();
    await this.loadSchedules();
  }

  async loadProfiles() {
    try {
      const response = await fetch('/api/profiles');
      if (!response.ok) throw new Error('Failed to load profiles');
      const data = await response.json();
      this.profiles = data.profiles || [];
      this.populateProfileSelects();
    } catch (error) {
      console.error('Error loading profiles:', error);
      this.showToast('Failed to load profiles', 'error');
    }
  }

  populateProfileSelects() {
    const selects = document.querySelectorAll('#create-profile');
    selects.forEach(select => {
      select.innerHTML = '<option value="">-- Select Profile --</option>';
      this.profiles.forEach(profile => {
        const option = document.createElement('option');
        option.value = profile.id;
        option.textContent = profile.name;
        select.appendChild(option);
      });
    });
  }

  async loadSchedules() {
    try {
      const filters = {};
      if (!this.showDisabled) {
        filters.enabled = 'true';
      }
      const data = await this.api.getSchedules(filters);
      this.schedules = data.schedules || [];
      this.renderSchedulesTable();
    } catch (error) {
      console.error('Error loading schedules:', error);
      this.showToast('Failed to load schedules', 'error');
    }
  }

  renderSchedulesTable() {
    const tbody = document.getElementById('schedules-tbody');
    const emptyState = document.getElementById('empty-state');

    if (this.schedules.length === 0) {
      tbody.innerHTML = '';
      emptyState.style.display = 'block';
      return;
    }

    emptyState.style.display = 'none';
    tbody.innerHTML = this.schedules.map(schedule => `
      <tr>
        <td>${this.escapeHtml(schedule.sync_name)}</td>
        <td>${this.escapeHtml(schedule.profileName)}</td>
        <td>
          <span class="status-badge">
            ${schedule.sync_type === 'full' ? 'Full' : 'Incremental'}
          </span>
        </td>
        <td><code>${this.escapeHtml(schedule.cron_expression)}</code></td>
        <td>
          <span class="status-badge ${schedule.enabled ? 'active' : 'inactive'}">
            ${schedule.enabled ? 'Active' : 'Inactive'}
          </span>
        </td>
        <td>${schedule.lastSync ? this.formatDate(schedule.lastSync) : '—'}</td>
        <td>${schedule.nextSync ? this.formatDate(schedule.nextSync) : '—'}</td>
        <td>
          <div class="actions-cell">
            <button class="action-btn play" onclick="syncUI.runSync(${schedule.id})">Run Now</button>
            <button class="action-btn edit" onclick="syncUI.showEditModal(${schedule.id})">Edit</button>
            <button class="action-btn delete" onclick="syncUI.showDeleteConfirmation(${schedule.id}, '${this.escapeHtml(schedule.sync_name)}')">Delete</button>
          </div>
        </td>
      </tr>
    `).join('');
  }

  // ========== Modal Management ==========

  showCreateModal() {
    document.getElementById('create-schedule-modal').style.display = 'flex';
    document.getElementById('create-schedule-form').reset();
    document.getElementById('create-preflight-results').style.display = 'none';
  }

  async showEditModal(scheduleId) {
    try {
      const data = await this.api.getSchedule(scheduleId);
      const schedule = data.schedule;

      document.getElementById('edit-schedule-id').value = schedule.id;
      document.getElementById('edit-name').value = schedule.sync_name;
      document.getElementById('edit-sync-type').value = schedule.sync_type;
      document.getElementById('edit-cron').value = schedule.cron_expression;
      document.getElementById('edit-enabled').checked = schedule.enabled ? true : false;

      document.getElementById('edit-schedule-modal').style.display = 'flex';
    } catch (error) {
      console.error('Error loading schedule for edit:', error);
      this.showToast('Failed to load schedule', 'error');
    }
  }

  showDeleteConfirmation(scheduleId, scheduleName) {
    document.getElementById('delete-schedule-name').textContent = scheduleName;
    document.getElementById('delete-confirm-btn').dataset.scheduleId = scheduleId;
    document.getElementById('delete-confirmation-modal').style.display = 'flex';
  }

  closeModal(e) {
    if (e.target.closest('.modal-overlay') || e.target.closest('.modal-close-btn') || e.target.closest('.modal-close-btn-form')) {
      e.currentTarget.closest('.modal').style.display = 'none';
    }
  }

  // ========== Form Handlers ==========

  async handleCreateSubmit(e) {
    e.preventDefault();

    const formData = new FormData(e.target);
    const data = {
      profileId: parseInt(formData.get('profileId')),
      syncName: formData.get('name'),
      syncType: formData.get('syncType'),
      cronExpression: formData.get('cronExpression'),
      conflictStrategy: formData.get('conflictStrategy')
    };

    // Validate
    if (!data.profileId || !data.syncName || !data.syncType || !data.cronExpression) {
      this.showToast('Please fill all required fields', 'error');
      return;
    }

    if (!this.validateCron(data.cronExpression)) {
      document.getElementById('create-cron-error').textContent = 'Invalid cron expression';
      this.showToast('Invalid cron expression', 'error');
      return;
    }

    try {
      const result = await this.api.createSchedule(data);
      this.showToast('Sync schedule created successfully!', 'success');
      document.getElementById('create-schedule-modal').style.display = 'none';
      await this.loadSchedules();
      
      // If initial sync started, show monitoring
      if (result.jobId) {
        this.showJobMonitoringModal(result.jobId);
      }
    } catch (error) {
      console.error('Error creating schedule:', error);
      this.showToast(error.message, 'error');
    }
  }

  async handleEditSubmit(e) {
    e.preventDefault();

    const formData = new FormData(e.target);
    const scheduleId = parseInt(formData.get('scheduleId'));
    const data = {
      syncName: formData.get('name'),
      syncType: formData.get('syncType'),
      cronExpression: formData.get('cronExpression'),
      enabled: document.getElementById('edit-enabled').checked
    };

    try {
      await this.api.updateSchedule(scheduleId, data);
      this.showToast('Schedule updated successfully!', 'success');
      document.getElementById('edit-schedule-modal').style.display = 'none';
      await this.loadSchedules();
    } catch (error) {
      console.error('Error updating schedule:', error);
      this.showToast(error.message, 'error');
    }
  }

  async confirmDelete() {
    const scheduleId = parseInt(document.getElementById('delete-confirm-btn').dataset.scheduleId);
    try {
      await this.api.deleteSchedule(scheduleId);
      this.showToast('Schedule deleted successfully!', 'success');
      document.getElementById('delete-confirmation-modal').style.display = 'none';
      await this.loadSchedules();
    } catch (error) {
      console.error('Error deleting schedule:', error);
      this.showToast(error.message, 'error');
    }
  }

  // ========== Execution & Monitoring ==========

  async runSync(scheduleId) {
    try {
      const result = await this.api.runSyncNow(scheduleId);
      this.showJobMonitoringModal(result.jobId);
      this.showToast('Sync started!', 'success');
    } catch (error) {
      console.error('Error triggering sync:', error);
      this.showToast(error.message, 'error');
    }
  }

  async showJobMonitoringModal(jobId) {
    this.currentJob = { jobId, startTime: Date.now() };
    document.getElementById('job-id').textContent = jobId;
    document.getElementById('job-monitoring-modal').style.display = 'flex';
    
    // Start polling for updates
    this.pollJobStatus();
  }

  async pollJobStatus() {
    if (!this.currentJob) return;

    try {
      const logs = await this.api.getSyncLogs(this.currentJob.jobId);
      
      document.getElementById('job-status').textContent = logs.status;
      document.getElementById('job-status').className = `value status-badge ${logs.status}`;
      document.getElementById('job-rows-synced').textContent = logs.rowsSynced || 0;
      document.getElementById('job-rows-failed').textContent = logs.rowsFailed || 0;
      document.getElementById('job-rows-skipped').textContent = logs.rowsSkipped || 0;

      // Update progress (mock: 0-100 based on rows)
      const progress = Math.min(100, Math.round((logs.rowsSynced || 0) / 10));
      const progressBar = document.getElementById('job-progress-bar');
      progressBar.style.width = `${progress}%`;
      document.getElementById('job-progress-text').textContent = `${progress}%`;

      // Update duration
      const duration = Math.round((Date.now() - this.currentJob.startTime) / 1000);
      document.getElementById('job-duration').textContent = `${duration}s`;

      // If job is complete, show completion message
      if (['completed', 'failed', 'cancelled'].includes(logs.status)) {
        this.handleJobCompletion(logs);
        return;
      }

      // Continue polling
      setTimeout(() => this.pollJobStatus(), 1000);
    } catch (error) {
      console.error('Error polling job status:', error);
    }
  }

  handleJobCompletion(logs) {
    const status = logs.status;
    if (status === 'completed') {
      this.showToast('Sync completed successfully!', 'success');
    } else if (status === 'failed') {
      this.showToast(`Sync failed: ${logs.errorMessage}`, 'error');
    } else if (status === 'cancelled') {
      this.showToast('Sync cancelled', 'warning');
    }

    // Close monitoring modal after 2 seconds
    setTimeout(() => {
      document.getElementById('job-monitoring-modal').style.display = 'none';
      this.currentJob = null;
      this.loadSchedules();
    }, 2000);
  }

  async cancelCurrentJob() {
    if (!this.currentJob) return;

    try {
      await this.api.cancelSync(this.currentJob.jobId);
      this.showToast('Sync cancelled', 'warning');
    } catch (error) {
      console.error('Error cancelling sync:', error);
      this.showToast(error.message, 'error');
    }
  }

  toggleLogsPanel() {
    const container = document.getElementById('job-logs-container');
    const btn = document.getElementById('job-logs-toggle');
    
    if (container.style.display === 'none') {
      container.style.display = 'block';
      btn.textContent = '▼ Hide';
    } else {
      container.style.display = 'none';
      btn.textContent = '▶ Show';
    }
  }

  // ========== Pre-flight Checks ==========

  async runPreflightCheck() {
    const formData = new FormData(document.getElementById('create-schedule-form'));
    const profileId = parseInt(formData.get('profileId'));
    const syncType = formData.get('syncType');

    if (!profileId) {
      this.showToast('Please select a profile', 'error');
      return;
    }

    try {
      const result = await this.api.preflightCheck(profileId, syncType);
      this.renderPreflightResults(result.checks);
    } catch (error) {
      console.error('Pre-flight check error:', error);
      this.showToast(error.message, 'error');
    }
  }

  renderPreflightResults(checks) {
    const container = document.getElementById('create-preflight-results');
    const itemsContainer = document.getElementById('create-preflight-items');

    const items = [
      { name: 'Connection Test', check: checks.connectionTest },
      { name: 'Conflict Detection', check: checks.conflictDetection },
      { name: 'Incremental Capability', check: checks.incrementalCapability }
    ];

    itemsContainer.innerHTML = items.map(item => `
      <div class="preflight-item ${item.check.passed ? 'pass' : 'fail'}">
        <span class="message">${item.name}: ${item.check.message}</span>
      </div>
    `).join('');

    container.style.display = 'block';
  }

  // ========== Utility Functions ==========

  setFrequencyPreset(e) {
    e.preventDefault();
    const cron = e.target.dataset.cron;
    const form = e.target.closest('form');
    
    if (form.id === 'create-schedule-form') {
      document.getElementById('create-cron').value = cron;
      // Highlight active preset
      document.querySelectorAll('#create-schedule-form .preset-btn').forEach(btn => {
        btn.classList.remove('active');
      });
      e.target.classList.add('active');
    } else if (form.id === 'edit-schedule-form') {
      document.getElementById('edit-cron').value = cron;
      document.querySelectorAll('#edit-schedule-form .preset-btn').forEach(btn => {
        btn.classList.remove('active');
      });
      e.target.classList.add('active');
    }
  }

  validateCron(cronExpression) {
    // Basic cron validation (minute hour day month day-of-week)
    const parts = cronExpression.trim().split(/\s+/);
    if (parts.length !== 5) return false;
    // Could add more sophisticated validation here
    return true;
  }

  formatDate(dateString) {
    const date = new Date(dateString);
    return date.toLocaleString();
  }

  escapeHtml(text) {
    if (!text) return '';
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  showToast(message, type = 'info') {
    const container = document.getElementById('toast-container');
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.innerHTML = `
      <div class="toast-message">${this.escapeHtml(message)}</div>
      <button class="toast-close" onclick="this.parentElement.remove()">×</button>
    `;
    container.appendChild(toast);

    setTimeout(() => {
      toast.remove();
    }, 5000);
  }
}

// ============================================================================
// Initialize
// ============================================================================

let syncUI;

document.addEventListener('DOMContentLoaded', async () => {
  // Wait for window.api to be available (initialized in app.js)
  // Retry up to 10 times (1 second total) in case app.js loads after this event
  let attempts = 0;
  while (!window.api && attempts < 10) {
    await new Promise(resolve => setTimeout(resolve, 100));
    attempts++;
  }

  if (!window.api) {
    console.error('Global api() helper not found. Make sure app.js is loaded before sync.js');
    return;
  }

  syncUI = new SyncUI(window.api);
  await syncUI.initialize();
  
  // Also initialize when Sync Schedules tab is clicked
  const syncButton = document.querySelector('[data-view="sync-schedules"]');
  if (syncButton) {
    syncButton.addEventListener('click', async () => {
      await syncUI.initialize();
    });
  }
});
