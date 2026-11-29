/* Mobile Sync Guided Setup Wizard & Status Dashboard */

let syncWizardState = {
  status: null,
  env: null,
  pairing: null,
  mode: 'loading', // 'loading' | 'dashboard' | 'wizard'
  step: 1, // 1 | 2 | 3
  method: 'github-gist', // 'github-gist' | 'tailscale' | 'relay'
  platform: 'android', // 'android' | 'ios'
  showQrInDashboard: true,
  confirmDisconnect: false,
  disconnectTimer: null,
  busy: false,
  relayBusy: false,
  error: '',
  lastSetupResult: null,
  embeddedRelayInfo: null,
  ghToken: '',
  ghGistId: '',
  ghEncryptionKey: '',
  ghPwaUrl: '',
  autoSync: true,
  tsRelayUrl: '',
  tsToken: '',
  relayRawInput: '',
  relayUrl: '',
  relayToken: '',
};

function formatSyncError(err, fallback) {
  const msg = err?.message || fallback;
  if (/route not found/i.test(msg)) {
    return 'The running cork server is an older version without sync endpoints. Run "cork" (or "cork --restart") to restart it, then reload this page.';
  }
  return msg;
}

function updateSyncHeaderControls() {
  const syncNowBtn = document.getElementById('sync-now-btn');
  const syncNowLabel = document.getElementById('sync-now-label');
  if (!syncNowBtn) return;

  const st = syncWizardState.status;
  const configured = st ? Boolean(st.configured) : Boolean(state.syncConfigured);
  syncNowBtn.style.display = configured ? 'inline-flex' : 'none';
  if (!configured) {
    syncNowBtn.disabled = false;
    syncNowBtn.classList.remove('syncing', 'has-pending');
    if (syncNowLabel) syncNowLabel.textContent = 'Sync now';
    return;
  }

  const busy = Boolean(syncWizardState.busy);
  const pendingOps = Number(st?.pendingOpsTotal || 0);
  syncNowBtn.disabled = busy;
  syncNowBtn.classList.toggle('syncing', busy);
  syncNowBtn.classList.toggle('has-pending', !busy && pendingOps > 0);
  if (syncNowLabel) {
    syncNowLabel.textContent = busy ? 'Syncing...' : 'Sync now';
  }
  syncNowBtn.title = busy
    ? 'Syncing projects...'
    : pendingOps > 0
      ? `Sync all projects now (${pendingOps} pending mobile update(s))`
      : 'Sync all projects now';
}

function updateSyncStatusDot() {
  const dot = document.getElementById('sync-status-dot');
  const btn = document.getElementById('sync-setup-btn');
  const st = syncWizardState.status;
  if (dot && btn) {
    dot.classList.remove('connected', 'pending', 'error');
    if (!st || !st.configured) {
      btn.title = 'Set up Mobile PWA sync';
    } else if (!st.relayReachable) {
      dot.classList.add('error');
      btn.title = `Mobile sync error: ${st.relayError || 'unreachable'}`;
    } else if (st.pendingOpsTotal > 0) {
      dot.classList.add('pending');
      btn.title = `Mobile sync (${st.pendingOpsTotal} pending mobile update(s))`;
    } else {
      dot.classList.add('connected');
      const label = st.config?.provider === 'github-gist' ? 'GitHub Gist' : 'Relay';
      btn.title = `Mobile sync active via ${label} (${st.remoteProjectCount} remote project(s))`;
    }
  }
  updateSyncHeaderControls();
}

async function loadSyncStatus() {
  try {
    const data = await api('/api/sync/status', { silent: true });
    syncWizardState.status = data;
    state.syncConfigured = Boolean(data?.configured);
    updateSyncStatusDot();
  } catch {
    // Non-fatal during boot
  }
}

async function refreshSyncModalData(preserveWizardMode) {
  try {
    const [status, env, pairing] = await Promise.all([
      api('/api/sync/status', { silent: true }),
      api('/api/sync/environment', { silent: true }),
      api('/api/sync/pairing', { silent: true }),
    ]);

    syncWizardState.status = status;
    syncWizardState.env = env;
    syncWizardState.pairing = pairing;
    state.syncConfigured = Boolean(status?.configured);

    if (!syncWizardState.ghPwaUrl) {
      syncWizardState.ghPwaUrl = env.defaultPwaUrl || 'https://p4ckp4ck.github.io/cork';
    }
    if (!syncWizardState.tsRelayUrl && env.tailscale?.httpsUrl) {
      syncWizardState.tsRelayUrl = env.tailscale.httpsUrl;
    }
    if (!syncWizardState.tsToken && env.suggestedToken) {
      syncWizardState.tsToken = env.suggestedToken;
    }

    if (!preserveWizardMode) {
      if (status && status.configured) {
        syncWizardState.mode = 'dashboard';
        syncWizardState.autoSync = Boolean(status.config?.autoSync);
        if (status.config?.pwaUrl) {
          syncWizardState.ghPwaUrl = status.config.pwaUrl;
        }
      } else {
        syncWizardState.mode = 'wizard';
        syncWizardState.step = 1;
      }
    }
    updateSyncStatusDot();
  } catch (err) {
    syncWizardState.error = formatSyncError(err, 'Failed to load sync status.');
    if (syncWizardState.mode === 'loading') {
      syncWizardState.mode = 'wizard';
    }
  }
  renderSyncModal();
}

function openSyncModal() {
  const modal = document.getElementById('sync-modal');
  if (!modal) return;
  syncWizardState.error = '';
  syncWizardState.confirmDisconnect = false;
  syncWizardState.mode = 'loading';
  modal.classList.add('open');
  renderSyncModal();
  void refreshSyncModalData(false);
}

function closeSyncModal() {
  const modal = document.getElementById('sync-modal');
  if (!modal) return;
  modal.classList.remove('open');
  if (syncWizardState.disconnectTimer) {
    clearTimeout(syncWizardState.disconnectTimer);
    syncWizardState.disconnectTimer = null;
  }
}

function setSyncWizardStep(step) {
  syncWizardState.error = '';
  syncWizardState.step = step;
  renderSyncModal();
}

function selectSyncMethod(method) {
  syncWizardState.method = method;
  syncWizardState.error = '';
  syncWizardState.step = 2;
  renderSyncModal();
}

function enterSyncReconfigureWizard() {
  syncWizardState.mode = 'wizard';
  syncWizardState.step = 1;
  syncWizardState.error = '';
  syncWizardState.lastSetupResult = null;
  renderSyncModal();
}

function returnToSyncDashboard() {
  if (syncWizardState.status?.configured) {
    syncWizardState.mode = 'dashboard';
    syncWizardState.error = '';
    renderSyncModal();
  }
}

function setSyncInstallPlatform(platform) {
  syncWizardState.platform = platform === 'ios' ? 'ios' : 'android';
  renderSyncModal();
}

function toggleDashboardQr() {
  syncWizardState.showQrInDashboard = !syncWizardState.showQrInDashboard;
  renderSyncModal();
}

async function recheckSyncEnvironment() {
  try {
    const env = await api('/api/sync/environment', { silent: true });
    syncWizardState.env = env;
    if (!syncWizardState.tsRelayUrl && env.tailscale?.httpsUrl) {
      syncWizardState.tsRelayUrl = env.tailscale.httpsUrl;
    }
    showToast('Environment re-checked');
  } catch (err) {
    syncWizardState.error = formatSyncError(err, 'Environment check failed');
  }
  renderSyncModal();
}

function parseRawRelayInputClient(raw) {
  syncWizardState.relayRawInput = raw;
  const text = String(raw || '').trim();
  if (!text) return;

  if (text.includes('#pair=')) {
    const idx = text.indexOf('#');
    const base = idx > 0 ? text.slice(0, idx).replace(/\/+$/, '') : '';
    const params = new URLSearchParams(text.slice(idx + 1));
    const tok = params.get('pair');
    const urlP = params.get('url');
    if (urlP || base) syncWizardState.relayUrl = (urlP || base).trim();
    if (tok) syncWizardState.relayToken = tok.trim();
  } else {
    const uMatch = text.match(/(?:--url|-u)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/i);
    const tMatch = text.match(/(?:--token|-t)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/i);
    if (uMatch) syncWizardState.relayUrl = (uMatch[1] || uMatch[2] || uMatch[3] || '').trim();
    if (tMatch) syncWizardState.relayToken = (tMatch[1] || tMatch[2] || tMatch[3] || '').trim();
    if (!uMatch && /^https?:\/\//i.test(text) && !text.includes(' ')) {
      syncWizardState.relayUrl = text.replace(/\/+$/, '');
    }
  }

  const urlEl = document.getElementById('sw-relay-url');
  const tokEl = document.getElementById('sw-relay-token');
  if (urlEl && syncWizardState.relayUrl) urlEl.value = syncWizardState.relayUrl;
  if (tokEl && syncWizardState.relayToken) tokEl.value = syncWizardState.relayToken;
}

async function startEmbeddedRelayFromWizard() {
  if (syncWizardState.relayBusy) return;
  syncWizardState.relayBusy = true;
  syncWizardState.error = '';
  renderSyncModal();

  try {
    const publicUrl = (syncWizardState.tsRelayUrl || '').trim() || undefined;
    const token = (syncWizardState.tsToken || '').trim() || undefined;
    const res = await api('/api/sync/relay/start', {
      method: 'POST',
      body: JSON.stringify({ port: 4180, publicUrl, token }),
    });
    syncWizardState.embeddedRelayInfo = res;
    if (res.token) syncWizardState.tsToken = res.token;
    if (res.publicUrl && !syncWizardState.tsRelayUrl) {
      syncWizardState.tsRelayUrl = res.publicUrl;
    }
    showToast(res.alreadyRunning ? 'Local relay is already running on :4180' : 'Local relay started on :4180');
  } catch (err) {
    syncWizardState.error = formatSyncError(err, 'Could not start local relay');
  } finally {
    syncWizardState.relayBusy = false;
    renderSyncModal();
  }
}

async function submitSyncWizardSetup(method) {
  if (syncWizardState.busy) return;
  syncWizardState.busy = true;
  syncWizardState.error = '';
  renderSyncModal();

  try {
    let payload;
    if (method === 'github-gist') {
      const tokenInput = (syncWizardState.ghToken || '').trim();
      if (!tokenInput) {
        throw new Error('Please paste your GitHub token (with "gist" scope) first.');
      }
      if (tokenInput.includes('#pair-gh=')) {
        payload = {
          provider: 'github-gist',
          rawInput: tokenInput,
          pwaUrl: (syncWizardState.ghPwaUrl || '').trim() || undefined,
          autoSync: syncWizardState.autoSync,
        };
      } else {
        payload = {
          provider: 'github-gist',
          token: tokenInput,
          gistId: (syncWizardState.ghGistId || '').trim() || undefined,
          encryptionKey: (syncWizardState.ghEncryptionKey || '').trim() || undefined,
          pwaUrl: (syncWizardState.ghPwaUrl || '').trim() || undefined,
          autoSync: syncWizardState.autoSync,
        };
      }
    } else if (method === 'tailscale') {
      const relayUrl = (syncWizardState.tsRelayUrl || '').trim();
      const token = (syncWizardState.tsToken || '').trim();
      if (!relayUrl || !token) {
        throw new Error('Both the Tailscale HTTPS URL and Relay Token are required.');
      }
      payload = {
        provider: 'relay',
        relayUrl,
        token,
        autoSync: syncWizardState.autoSync,
      };
    } else {
      const relayUrl = (syncWizardState.relayUrl || '').trim();
      const token = (syncWizardState.relayToken || '').trim();
      const rawInput = (syncWizardState.relayRawInput || '').trim();
      if ((!relayUrl || !token) && !rawInput) {
        throw new Error('Enter your Relay URL and Token (or paste a setup command / #pair link).');
      }
      payload = {
        provider: 'relay',
        relayUrl,
        token,
        rawInput: rawInput || undefined,
        autoSync: syncWizardState.autoSync,
      };
    }

    const res = await api('/api/sync/setup', {
      method: 'POST',
      silent: true,
      body: JSON.stringify(payload),
    });

    syncWizardState.lastSetupResult = res;
    syncWizardState.pairing = {
      configured: true,
      provider: res.provider,
      encrypted: Boolean(res.encrypted),
      pairingUrl: res.pairingUrl,
      previewUrl: res.previewUrl,
      qrSvg: res.qrSvg,
      pwaUrl: res.pwaUrl,
      pwaReachable: res.pwaReachable,
      gistId: res.gistId,
      gistUrl: res.gistUrl,
      relayUrl: res.relayUrl,
    };

    await Promise.all([refreshSyncModalData(true), loadBoard(), loadProjects()]);
    syncWizardState.mode = 'wizard';
    syncWizardState.step = 3;
    showToast('Mobile sync connected!');
  } catch (err) {
    syncWizardState.error = formatSyncError(err, 'Setup failed.');
  } finally {
    syncWizardState.busy = false;
    renderSyncModal();
  }
}

async function triggerSyncNow() {
  if (syncWizardState.busy) return;
  syncWizardState.busy = true;
  syncWizardState.error = '';
  updateSyncHeaderControls();
  const modalEl = document.getElementById('sync-modal');
  if (modalEl && modalEl.classList.contains('open')) {
    renderSyncModal();
  }

  try {
    const res = await api('/api/sync', {
      method: 'POST',
      silent: true,
      body: JSON.stringify({ all: true }),
    });
    const syncedCount = Array.isArray(res.synced) ? res.synced.length : 0;
    const applied = Array.isArray(res.synced)
      ? res.synced.reduce((acc, item) => acc + (item.appliedCount || 0), 0)
      : 0;
    const errors = Array.isArray(res.errors) ? res.errors : [];
    if (errors.length > 0) {
      const firstErr = errors[0]?.error || 'Sync completed with errors';
      syncWizardState.error = firstErr;
      showToast(`Synced ${syncedCount} project(s), ${errors.length} error(s): ${firstErr}`);
    } else {
      showToast(
        applied > 0
          ? `Synced ${syncedCount} project(s), applied ${applied} mobile update(s)`
          : `Synced ${syncedCount} project(s)`
      );
    }
    const isModalOpenNow = Boolean(document.getElementById('sync-modal')?.classList.contains('open'));
    await Promise.all([
      isModalOpenNow ? refreshSyncModalData(true) : loadSyncStatus(),
      loadBoard(),
      loadProjects(),
    ]);
  } catch (err) {
    const msg = formatSyncError(err, 'Sync failed.');
    syncWizardState.error = msg;
    if (!document.getElementById('sync-modal')?.classList.contains('open')) {
      showToast(msg);
    }
  } finally {
    syncWizardState.busy = false;
    updateSyncHeaderControls();
    const modalAfter = document.getElementById('sync-modal');
    if (modalAfter && modalAfter.classList.contains('open')) {
      renderSyncModal();
    }
  }
}

async function triggerSyncNowFromModal() {
  return triggerSyncNow();
}

async function toggleAutoSyncFromModal(checked) {
  try {
    const res = await api('/api/sync/config', {
      method: 'PATCH',
      body: JSON.stringify({ autoSync: Boolean(checked) }),
    });
    syncWizardState.status = res.status;
    syncWizardState.pairing = { configured: true, ...res.pairing };
    syncWizardState.autoSync = Boolean(checked);
    updateSyncStatusDot();
    showToast(checked ? 'Auto-sync enabled' : 'Auto-sync disabled');
  } catch (err) {
    syncWizardState.error = formatSyncError(err, 'Failed to update auto-sync.');
  }
  renderSyncModal();
}

async function updateDashboardPwaUrl() {
  const input = document.getElementById('sw-dash-pwa-url');
  const nextUrl = input ? input.value.trim() : '';
  if (!nextUrl) return;
  try {
    const res = await api('/api/sync/config', {
      method: 'PATCH',
      body: JSON.stringify({ pwaUrl: nextUrl }),
    });
    syncWizardState.status = res.status;
    syncWizardState.pairing = { configured: true, ...res.pairing };
    syncWizardState.ghPwaUrl = nextUrl;
    showToast('Updated mobile app URL & QR code');
  } catch (err) {
    syncWizardState.error = formatSyncError(err, 'Invalid URL');
  }
  renderSyncModal();
}

async function handleDisconnectSync() {
  if (!syncWizardState.confirmDisconnect) {
    syncWizardState.confirmDisconnect = true;
    if (syncWizardState.disconnectTimer) clearTimeout(syncWizardState.disconnectTimer);
    syncWizardState.disconnectTimer = setTimeout(() => {
      syncWizardState.confirmDisconnect = false;
      renderSyncModal();
    }, 3500);
    renderSyncModal();
    return;
  }

  if (syncWizardState.disconnectTimer) {
    clearTimeout(syncWizardState.disconnectTimer);
    syncWizardState.disconnectTimer = null;
  }
  syncWizardState.confirmDisconnect = false;

  try {
    await api('/api/sync/config', { method: 'DELETE' });
    state.syncConfigured = false;
    syncWizardState.status = null;
    syncWizardState.pairing = { configured: false };
    syncWizardState.lastSetupResult = null;
    updateSyncStatusDot();
    showToast('Disconnected mobile sync');
    await refreshSyncModalData(false);
  } catch (err) {
    syncWizardState.error = formatSyncError(err, 'Could not disconnect');
    renderSyncModal();
  }
}

async function enableSyncEncryptionFromModal() {
  if (syncWizardState.busy) return;
  syncWizardState.busy = true;
  syncWizardState.error = '';
  renderSyncModal();

  try {
    const res = await api('/api/sync/encrypt', { method: 'POST', silent: true });
    syncWizardState.showQrInDashboard = true;
    await Promise.all([refreshSyncModalData(true), loadBoard(), loadProjects()]);
    showToast(
      res.alreadyEncrypted
        ? 'GitHub Gist is already E2E encrypted.'
        : 'E2E encryption enabled! Re-scan the QR code on your phone.'
    );
  } catch (err) {
    syncWizardState.error = formatSyncError(err, 'Could not enable E2E encryption.');
  } finally {
    syncWizardState.busy = false;
    renderSyncModal();
  }
}

function renderInstallInstructionsHtml(pairing) {
  const isIos = syncWizardState.platform === 'ios';
  const links = syncWizardState.env?.links || {};
  const isGitHub = pairing?.provider === 'github-gist';
  const pwaReachable = pairing?.pwaReachable !== false;

  return `
    ${isGitHub && !pwaReachable ? `
      <div class="sync-callout-warn">
        <strong>One-time GitHub Pages check:</strong> The hosted Mobile PWA at <code>${esc(pairing.pwaUrl)}</code> wasn't reachable yet.
        If you forked or own the repo, open <a href="${esc(links.githubPagesSettingsUrl || 'https://github.com/P4ckP4ck/cork/settings/pages')}" target="_blank" rel="noopener noreferrer" style="color:inherit;font-weight:700;">GitHub Pages Settings ↗</a> and set <strong>Source → GitHub Actions</strong> (takes ~30s), or test immediately with <strong>Preview Mobile App</strong> below.
      </div>
    ` : ''}
    <div class="sync-qr-wrap">
      <div class="sync-qr-card">${pairing?.qrSvg || ''}</div>
      <div class="sync-qr-side">
        <div class="sync-platform-tabs" role="tablist">
          <button type="button" class="sync-platform-tab ${!isIos ? 'active' : ''}" onclick="setSyncInstallPlatform('android')">Android (APK / Chrome)</button>
          <button type="button" class="sync-platform-tab ${isIos ? 'active' : ''}" onclick="setSyncInstallPlatform('ios')">iOS (Safari)</button>
        </div>
        ${!isIos ? `
          <ol class="sync-install-steps">
            <li><strong>Native APK (no GitHub Pages needed):</strong> Download <code>cork-android.apk</code> from <a href="${esc(links.androidReleasesUrl || 'https://github.com/P4ckP4ck/cork/releases')}" target="_blank" rel="noopener noreferrer" style="color:var(--accent);font-weight:600;">GitHub Releases ↗</a>, install it, and tap <strong>Scan QR Code</strong> inside the app.</li>
            <li><strong>Or Browser PWA:</strong> Scan this QR code with your camera → open in Chrome → tap <strong>Install App</strong>.</li>
          </ol>
        ` : `
          <ol class="sync-install-steps">
            <li>Point your iPhone Camera at this QR code and tap the <strong>Safari</strong> banner.</li>
            <li>Tap <strong>Share</strong> (<span aria-hidden="true">□↑</span>) → <strong>Add to Home Screen</strong>.</li>
          </ol>
        `}
        <div class="sync-link-row">
          <button type="button" class="btn" onclick="copyToClipboard(${esc(JSON.stringify(pairing?.pairingUrl || ''))}, 'Pairing link copied')">Copy Pairing Link</button>
          ${pairing?.previewUrl ? `<a class="btn" href="${esc(pairing.previewUrl)}" target="_blank" rel="noopener noreferrer">Preview Mobile App ↗</a>` : ''}
        </div>
        <div class="answer-hint">${
          isGitHub && pairing?.encrypted
            ? 'Generated locally — includes your E2E decryption key in the URL fragment (never sent to servers).'
            : 'Generated locally — your token stays on this computer.'
        }</div>
      </div>
    </div>
  `;
}

function renderSyncWizardStep2Html() {
  const env = syncWizardState.env || {};
  const links = env.links || {};
  const method = syncWizardState.method;

  if (method === 'github-gist') {
    return `
      <div class="sync-guide-box">
        <div class="sync-guide-step">
          <div class="sync-guide-step-head">
            <span>Step 1 — Create a GitHub token (only needs <code>gist</code> permission)</span>
          </div>
          <p>Tasks are <strong>end-to-end encrypted (AES-256-GCM)</strong> on your device before being stored in a secret GitHub Gist — neither GitHub nor anyone with the URL can read them.</p>
          <div class="sync-link-row">
            <a class="btn btn-primary" href="${esc(links.githubTokenUrl || 'https://github.com/settings/tokens/new?scopes=gist&description=cork-mobile-sync')}" target="_blank" rel="noopener noreferrer">Create Classic Token (pre-filled) ↗</a>
            <a class="btn" href="${esc(links.githubFineGrainedUrl || 'https://github.com/settings/personal-access-tokens/new')}" target="_blank" rel="noopener noreferrer">Fine-grained PAT ↗</a>
          </div>
        </div>

        <div class="sync-guide-step">
          <div class="sync-guide-step-head">
            <span>Step 2 — Paste token (or full pairing link from another PC)</span>
          </div>
          <div class="field">
            <label for="sw-gh-token">GitHub Personal Access Token (or <code>#pair-gh=...</code> URL)</label>
            <input type="password" id="sw-gh-token" placeholder="ghp_... or github_pat_..." value="${esc(syncWizardState.ghToken)}" oninput="syncWizardState.ghToken = this.value" />
          </div>
          <label class="agent-checkbox-row">
            <input type="checkbox" ${syncWizardState.autoSync ? 'checked' : ''} onchange="syncWizardState.autoSync = this.checked" />
            <span>Auto-sync when cork starts or backlog changes</span>
          </label>
          <details class="agent-snippet-details">
            <summary class="agent-snippet-summary">
              <span>Advanced (existing Gist ID, E2E key for a 2nd PC, or Mobile PWA URL)</span>
            </summary>
            <div style="padding:10px; display:flex; flex-direction:column; gap:10px; border-top:1px solid var(--border);">
              <div class="field">
                <label for="sw-gh-gist">Existing Gist ID (optional)</label>
                <input type="text" id="sw-gh-gist" placeholder="Leave blank to auto-create / auto-reuse" value="${esc(syncWizardState.ghGistId)}" oninput="syncWizardState.ghGistId = this.value" />
              </div>
              <div class="field">
                <label for="sw-gh-key">Encryption Key (optional — paste only if connecting a 2nd PC)</label>
                <input type="password" id="sw-gh-key" placeholder="Auto-generated for new Gists (43-char base64url)" value="${esc(syncWizardState.ghEncryptionKey)}" oninput="syncWizardState.ghEncryptionKey = this.value" />
              </div>
              <div class="field">
                <label for="sw-gh-pwa">Mobile App URL (GitHub Pages)</label>
                <input type="url" id="sw-gh-pwa" value="${esc(syncWizardState.ghPwaUrl)}" oninput="syncWizardState.ghPwaUrl = this.value" />
              </div>
            </div>
          </details>
        </div>
      </div>
    `;
  }

  if (method === 'tailscale') {
    const ts = env.tailscale || {};
    const relayInfo = syncWizardState.embeddedRelayInfo;
    const serveCmd = 'tailscale serve --bg 4180';
    const standaloneCmd = `cork relay --port 4180${syncWizardState.tsRelayUrl ? ` --public-url ${syncWizardState.tsRelayUrl}` : ''}`;

    return `
      <div class="sync-guide-box">
        ${ts.running && ts.httpsUrl ? `
          <div class="sync-callout-ok">
            <strong>Tailscale detected:</strong> <code>${esc(ts.httpsUrl)}</code> is online and ready.
          </div>
        ` : `
          <div class="sync-callout-warn">
            <strong>${ts.installed ? 'Tailscale installed, not connected yet' : 'Tailscale not detected on this PC'}</strong>
            <div style="margin-top:6px;" class="sync-link-row">
              <a class="btn" href="${esc(links.tailscaleDownloadUrl || 'https://tailscale.com/download')}" target="_blank" rel="noopener noreferrer">Install Tailscale ↗</a>
              <a class="btn" href="${esc(links.tailscaleDnsUrl || 'https://login.tailscale.com/admin/dns')}" target="_blank" rel="noopener noreferrer">Enable MagicDNS + HTTPS ↗</a>
              <a class="btn" href="${esc(links.tailscaleAndroidUrl || '#')}" target="_blank" rel="noopener noreferrer">Android ↗</a>
              <a class="btn" href="${esc(links.tailscaleIosUrl || '#')}" target="_blank" rel="noopener noreferrer">iOS ↗</a>
              <button type="button" class="btn" onclick="recheckSyncEnvironment()">Re-check</button>
            </div>
          </div>
        `}

        <div class="sync-guide-step">
          <div class="sync-guide-step-head">
            <span>Step 1 — Start relay &amp; expose HTTPS over Tailscale</span>
            <button type="button" class="btn" ${syncWizardState.relayBusy ? 'disabled' : ''} onclick="startEmbeddedRelayFromWizard()">
              ${syncWizardState.relayBusy ? 'Starting...' : relayInfo || env.localRelay?.running ? 'Relay Running (:4180)' : 'Start Local Relay'}
            </button>
          </div>
          <p>Run <code>tailscale serve</code> once in your terminal so your phone can install the PWA over HTTPS (or run <code>cork relay</code> on an always-on Raspberry Pi / NAS):</p>
          <div class="sync-cmd-row">
            <code>${esc(serveCmd)}</code>
            <button type="button" class="btn" style="padding:2px 8px;font-size:11px;" onclick="copyToClipboard(${esc(JSON.stringify(serveCmd))}, 'Command copied')">Copy</button>
          </div>
          <div class="sync-cmd-row">
            <code>${esc(standaloneCmd)}</code>
            <button type="button" class="btn" style="padding:2px 8px;font-size:11px;" onclick="copyToClipboard(${esc(JSON.stringify(standaloneCmd))}, 'Command copied')">Copy</button>
          </div>
        </div>

        <div class="sync-guide-step">
          <div class="sync-guide-step-head">
            <span>Step 2 — Verify connection</span>
          </div>
          <div class="field">
            <label for="sw-ts-url">Tailscale HTTPS URL</label>
            <input type="url" id="sw-ts-url" placeholder="https://my-pc.your-tailnet.ts.net" value="${esc(syncWizardState.tsRelayUrl)}" oninput="syncWizardState.tsRelayUrl = this.value" />
          </div>
          <div class="field">
            <label for="sw-ts-token">Relay Secret Token</label>
            <input type="text" id="sw-ts-token" placeholder="Token printed by cork relay" value="${esc(syncWizardState.tsToken)}" oninput="syncWizardState.tsToken = this.value" />
          </div>
          <label class="agent-checkbox-row">
            <input type="checkbox" ${syncWizardState.autoSync ? 'checked' : ''} onchange="syncWizardState.autoSync = this.checked" />
            <span>Auto-sync when cork starts or backlog changes</span>
          </label>
        </div>
      </div>
    `;
  }

  const cfStepCmds = [
    'npm run build && node deploy/cloudflare/prepare.mjs',
    'cd deploy/cloudflare && npx wrangler d1 create cork-relay',
    'npx wrangler d1 execute cork-relay --remote --file=schema.sql',
    'npx wrangler secret put CORK_SYNC_TOKEN && npx wrangler deploy',
  ].join('\n');

  return `
    <div class="sync-guide-box">
      <div class="sync-guide-step">
        <div class="sync-guide-step-head">
          <span>Quick Paste (optional)</span>
        </div>
        <p>Paste a full <code>cork sync setup --url ... --token ...</code> command or <code>#pair=...</code> URL to fill both fields automatically:</p>
        <input type="text" id="sw-raw-paste" placeholder="cork sync setup --url https://... --token ..." value="${esc(syncWizardState.relayRawInput)}" oninput="parseRawRelayInputClient(this.value)" />
      </div>

      <details class="agent-snippet-details">
        <summary class="agent-snippet-summary">
          <span>Guide: Deploy free on Cloudflare Workers + D1 ${env.wrangler?.installed ? '(wrangler detected)' : ''}</span>
          <a class="btn" style="padding:2px 8px;font-size:11px;" href="${esc(links.cloudflareSignupUrl || 'https://dash.cloudflare.com/sign-up')}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">Cloudflare Dashboard ↗</a>
        </summary>
        <div style="padding:10px; border-top:1px solid var(--border); display:flex; flex-direction:column; gap:8px;">
          <p style="margin:0;font-size:12px;color:var(--text-secondary);">Run these commands in the <code>cork</code> repo (copy the <code>database_id</code> printed by step 2 into <code>deploy/cloudflare/wrangler.toml</code>):</p>
          <pre class="agent-snippet-pre" style="border-top:none;border-radius:6px;">${esc(cfStepCmds)}</pre>
          <button type="button" class="btn" style="align-self:flex-start;" onclick="copyToClipboard(${esc(JSON.stringify(cfStepCmds))}, 'Cloudflare commands copied')">Copy commands</button>
        </div>
      </details>

      <div class="sync-guide-step">
        <div class="sync-guide-step-head">
          <span>Relay Credentials</span>
        </div>
        <div class="field">
          <label for="sw-relay-url">Relay HTTPS URL</label>
          <input type="url" id="sw-relay-url" placeholder="https://cork-relay.your-name.workers.dev" value="${esc(syncWizardState.relayUrl)}" oninput="syncWizardState.relayUrl = this.value" />
        </div>
        <div class="field">
          <label for="sw-relay-token">Bearer Token</label>
          <input type="password" id="sw-relay-token" placeholder="Secret token" value="${esc(syncWizardState.relayToken)}" oninput="syncWizardState.relayToken = this.value" />
        </div>
        <label class="agent-checkbox-row">
          <input type="checkbox" ${syncWizardState.autoSync ? 'checked' : ''} onchange="syncWizardState.autoSync = this.checked" />
          <span>Auto-sync when cork starts or backlog changes</span>
        </label>
      </div>
    </div>
  `;
}

function renderSyncWizardHtml() {
  const step = syncWizardState.step;
  const env = syncWizardState.env || {};
  const tsDetected = Boolean(env.tailscale?.running && env.tailscale?.httpsUrl);

  const stepsHeader = `
    <div class="sync-steps">
      <div class="sync-step-pill ${step === 1 ? 'active' : step > 1 ? 'done' : ''}">1. Choose Method</div>
      <div class="sync-step-pill ${step === 2 ? 'active' : step > 2 ? 'done' : ''}">2. Connect</div>
      <div class="sync-step-pill ${step === 3 ? 'active' : ''}">3. Scan QR</div>
    </div>
  `;

  if (step === 1) {
    return `
      ${stepsHeader}
      ${syncWizardState.error ? `<div class="sync-callout-err">${esc(syncWizardState.error)}</div>` : ''}
      <div class="sync-method-grid">
        <button type="button" class="sync-method-card ${syncWizardState.method === 'github-gist' ? 'selected' : ''}" onclick="selectSyncMethod('github-gist')">
          <div class="sync-method-top">
            <span class="sync-method-title">GitHub Gist (No Server Needed)</span>
            <span class="sync-method-badge is-good">Recommended · E2E Encrypted</span>
          </div>
          <div class="sync-method-desc">End-to-end encrypted (<code>AES-256-GCM</code>) sync through one secret Gist on your GitHub account — works even when your PC is off. Only needs a GitHub token.</div>
        </button>

        <button type="button" class="sync-method-card ${syncWizardState.method === 'tailscale' ? 'selected' : ''}" onclick="selectSyncMethod('tailscale')">
          <div class="sync-method-top">
            <span class="sync-method-title">Tailscale + Built-in Relay</span>
            <span class="sync-method-badge ${tsDetected ? 'is-good' : 'is-neutral'}">${tsDetected ? `Detected: ${esc(env.tailscale.dnsName)}` : 'Private Network'}</span>
          </div>
          <div class="sync-method-desc">Run <code>cork relay</code> on an always-on PC, Raspberry Pi, or NAS and connect privately via Tailscale HTTPS with zero third-party storage.</div>
        </button>

        <button type="button" class="sync-method-card ${syncWizardState.method === 'relay' ? 'selected' : ''}" onclick="selectSyncMethod('relay')">
          <div class="sync-method-top">
            <span class="sync-method-title">Cloudflare Workers / Docker / Existing Relay</span>
            <span class="sync-method-badge is-neutral">Custom Server</span>
          </div>
          <div class="sync-method-desc">Connect to a Cloudflare Worker + D1, a Docker container, or paste an existing <code>cork sync setup</code> / <code>#pair=</code> URL.</div>
        </button>
      </div>
      <div class="modal-actions">
        <div>
          ${syncWizardState.status?.configured ? `<button type="button" class="btn" onclick="returnToSyncDashboard()">Back to Dashboard</button>` : ''}
        </div>
        <div class="modal-actions-group">
          <button type="button" class="btn" onclick="closeSyncModal()">Cancel <kbd>Esc</kbd></button>
        </div>
      </div>
    `;
  }

  if (step === 2) {
    const submitLabel = syncWizardState.busy
      ? 'Connecting & syncing...'
      : syncWizardState.method === 'github-gist'
        ? 'Verify & Push Projects'
        : 'Test Connection & Push';

    return `
      ${stepsHeader}
      ${syncWizardState.error ? `<div class="sync-callout-err">${esc(syncWizardState.error)}</div>` : ''}
      ${renderSyncWizardStep2Html()}
      <div class="modal-actions">
        <button type="button" class="btn" onclick="setSyncWizardStep(1)">← Back</button>
        <div class="modal-actions-group">
          <button type="button" class="btn" onclick="closeSyncModal()">Cancel</button>
          <button type="button" class="btn btn-primary" ${syncWizardState.busy ? 'disabled' : ''} onclick="submitSyncWizardSetup('${esc(syncWizardState.method)}')">${esc(submitLabel)}</button>
        </div>
      </div>
    `;
  }

  const pairing = syncWizardState.pairing;
  const setupRes = syncWizardState.lastSetupResult;
  const syncedCount = setupRes?.initialSync?.syncedCount ?? syncWizardState.status?.remoteProjectCount ?? 0;

  return `
    ${stepsHeader}
    <div class="sync-callout-ok">
      <strong>Connected!</strong> Pushed ${syncedCount} project(s)${setupRes?.reusedExisting ? ' (reused existing sync Gist)' : ''}. Scan below to pair your phone.
    </div>
    ${renderInstallInstructionsHtml(pairing)}
    <div class="modal-actions">
      <button type="button" class="btn" onclick="returnToSyncDashboard()">View Sync Dashboard</button>
      <button type="button" class="btn btn-primary" onclick="closeSyncModal()">Done</button>
    </div>
  `;
}

function renderSyncDashboardHtml() {
  const st = syncWizardState.status;
  const cfg = st.config;
  const pairing = syncWizardState.pairing;
  const isGitHub = cfg.provider === 'github-gist';
  const projects = Array.isArray(st.projects) ? st.projects : [];

  return `
    ${syncWizardState.error ? `<div class="sync-callout-err">${esc(syncWizardState.error)}</div>` : ''}
    <div class="sync-summary-card">
      <div class="sync-summary-row">
        <span class="sync-summary-label">Provider</span>
        <span><strong>${isGitHub ? 'GitHub Gist (Zero Server)' : 'Self-Hosted Relay'}</strong>${cfg.githubUser ? ` · @${esc(cfg.githubUser)}` : ''}</span>
      </div>
      <div class="sync-summary-row">
        <span class="sync-summary-label">${isGitHub ? 'Secret Gist' : 'Relay URL'}</span>
        <span>
          ${isGitHub
            ? `<a href="${esc(cfg.gistUrl || cfg.relayUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--accent);font-family:ui-monospace,monospace;">${esc(cfg.gistId)} ↗</a>`
            : `<code>${esc(cfg.relayUrl)}</code>`}
        </span>
      </div>
      ${isGitHub ? `
        <div class="sync-summary-row">
          <span class="sync-summary-label">Encryption</span>
          <span>
            ${cfg.encrypted
              ? `<span class="agent-badge agent-badge-injected">End-to-end encrypted (AES-256-GCM)</span>`
              : `<span class="agent-badge agent-badge-exists">Not encrypted (legacy)</span> <button type="button" class="btn" style="padding:2px 8px;font-size:11px;margin-left:6px;" ${syncWizardState.busy ? 'disabled' : ''} onclick="enableSyncEncryptionFromModal()">Enable E2E Encryption</button>`}
          </span>
        </div>
      ` : ''}
      <div class="sync-summary-row">
        <span class="sync-summary-label">Status</span>
        <span class="agent-badge ${st.relayReachable ? 'agent-badge-injected' : 'agent-badge-exists'}">
          ${st.relayReachable ? `Connected · ${st.remoteProjectCount} remote · ${st.pendingOpsTotal} pending` : `Unreachable (${esc(st.relayError || 'error')})`}
        </span>
      </div>
    </div>

    <div class="sync-link-row">
      <button type="button" class="btn btn-primary" ${syncWizardState.busy ? 'disabled' : ''} onclick="triggerSyncNowFromModal()">
        ${syncWizardState.busy ? 'Syncing...' : 'Sync Now'}
      </button>
      <button type="button" class="btn" onclick="toggleDashboardQr()">
        ${syncWizardState.showQrInDashboard ? 'Hide QR Code' : 'Pair Phone / QR Code'}
      </button>
      <button type="button" class="btn" onclick="enterSyncReconfigureWizard()">Change Method</button>
    </div>

    <label class="agent-checkbox-row">
      <input type="checkbox" ${cfg.autoSync ? 'checked' : ''} onchange="toggleAutoSyncFromModal(this.checked)" />
      <span>Auto-sync on startup and when local board files change</span>
    </label>

    ${syncWizardState.showQrInDashboard && pairing?.configured ? `
      <div class="sync-guide-step">
        <div class="sync-guide-step-head">
          <span>Pair Phone / Install PWA</span>
        </div>
        ${renderInstallInstructionsHtml(pairing)}
        ${isGitHub ? `
          <div style="display:flex; gap:6px; align-items:center; margin-top:4px;">
            <input type="url" id="sw-dash-pwa-url" value="${esc(syncWizardState.ghPwaUrl || cfg.pwaUrl || '')}" placeholder="https://p4ckp4ck.github.io/cork" />
            <button type="button" class="btn" onclick="updateDashboardPwaUrl()">Update URL</button>
          </div>
        ` : ''}
      </div>
    ` : ''}

    ${projects.length > 0 ? `
      <div class="field">
        <label>Registered Projects (${projects.length})</label>
        <div class="sync-project-list">
          ${projects.map((p) => {
            const stateDesc = !p.exists
              ? 'missing on disk'
              : !p.hasBoard
                ? 'no board'
                : `${p.openCount} open${p.unansweredQuestionCount ? ` · ${p.unansweredQuestionCount} ?` : ''}`;
            const syncedLabel = p.lastSyncedAt ? formatRelativeTime(p.lastSyncedAt) : 'never';
            return `
              <div class="sync-project-row">
                <div>
                  <strong>${esc(p.name)}</strong>
                  <div class="sync-project-meta">${esc(stateDesc)}</div>
                </div>
                <div class="sync-project-meta" style="text-align:right;">
                  <div>Synced: ${esc(syncedLabel)}</div>
                  ${p.pendingOpsCount > 0 ? `<div style="color:var(--amber);font-weight:700;">${p.pendingOpsCount} pending</div>` : ''}
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    ` : ''}

    <div class="modal-actions">
      <button type="button" class="btn btn-danger" onclick="handleDisconnectSync()">
        ${syncWizardState.confirmDisconnect ? 'Click again to disconnect' : 'Disconnect'}
      </button>
      <button type="button" class="btn" onclick="closeSyncModal()">Close <kbd>Esc</kbd></button>
    </div>
  `;
}

function renderSyncModal() {
  const body = document.getElementById('sync-modal-body');
  const heading = document.getElementById('sync-modal-heading');
  updateSyncHeaderControls();
  if (!body) return;

  if (syncWizardState.mode === 'loading') {
    if (heading) heading.textContent = 'Mobile Sync';
    body.innerHTML = '<div style="padding:16px 0;font-size:13px;color:var(--muted);">Checking sync status and local environment...</div>';
    return;
  }

  if (syncWizardState.mode === 'dashboard' && syncWizardState.status?.configured) {
    if (heading) heading.textContent = 'Mobile Sync';
    body.innerHTML = renderSyncDashboardHtml();
    return;
  }

  if (heading) heading.textContent = 'Mobile Sync Setup';
  body.innerHTML = renderSyncWizardHtml();
}
