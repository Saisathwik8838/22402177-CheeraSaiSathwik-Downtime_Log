const CACHE_KEY = 'dl_ref_cache_v1';
const QUEUE_KEY = 'dl_offline_queue_v1';

const state = {
  online: navigator.onLine,
  tabletId: 'TAB-C1',
  cellId: 'C1',
  pin: '',
  role: null,
  activeTab: 'operator',
  taxonomy: null,
  stops: [],
  shifts: [],
  opFilter: 'all',
  selectedStopId: null,
  selectedParentCode: null,
  mgrTimer: null,
  selectedMgrShiftId: null,
};

const $ = (id) => document.getElementById(id);

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function makeUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function showMsg(text, kind = 'info') {
  const el = $('global-msg');
  if (!text) {
    el.className = 'alert hidden';
    el.textContent = '';
    return;
  }
  el.className = `alert alert-${kind}`;
  el.textContent = text;
}

function setOnline(flag) {
  state.online = Boolean(flag);
  const banner = $('net-banner');
  banner.textContent = state.online ? 'ONLINE' : 'OFFLINE — Queuing locally';
  banner.className = `net-banner ${state.online ? 'net-online' : 'net-offline'}`;
}

function loadQueue() {
  try {
    const raw = localStorage.getItem(QUEUE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveQueue(queue) {
  localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
  renderQueueBadge();
}

function saveRefCache() {
  // Zero PII: store only tablet/cell config, role capability, taxonomy, stops and shifts.
  const payload = {
    tabletId: state.tabletId,
    cellId: state.cellId,
    role: state.role,
    taxonomy: state.taxonomy,
    stops: state.stops,
    shifts: state.shifts,
  };
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(payload));
  } catch {
    // ignore storage quota failures on old tablets
  }
}

function loadRefCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function clearSessionState() {
  state.role = null;
  state.selectedStopId = null;
  state.selectedParentCode = null;
  stopManagerTimer();
  const cached = loadRefCache();
  if (cached) {
    cached.role = null;
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(cached));
    } catch { /* ignore */ }
  }
}

async function apiFetch(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    setOnline(false);
    const netErr = new Error('Network unavailable');
    netErr.isNetwork = true;
    throw netErr;
  }

  setOnline(true);
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }

  if (!res.ok) {
    const apiErr = new Error(json?.message || `HTTP ${res.status}`);
    apiErr.status = res.status;
    apiErr.code = json?.error;
    apiErr.details = json;
    throw apiErr;
  }
  return json;
}

function renderQueueBadge() {
  const queue = loadQueue();
  $('queue-count').textContent = String(queue.length);
  $('op-queue-count').textContent = String(queue.length);
  const listEl = $('op-queue-list');
  if (!queue.length) {
    listEl.textContent = 'No queued offline tags.';
  } else {
    listEl.innerHTML = queue
      .map((q) => `<div class="mono">${escapeHtml(q.stop_id)} &rarr; ${escapeHtml(q.code)} (${escapeHtml(q.client_recorded_at.slice(11, 19))} UTC)</div>`)
      .join('');
  }
}

function codeLabel(code) {
  if (!code) return 'Untagged';
  const found = state.taxonomy?.codes?.find((c) => c.code === code);
  return found ? found.label : code;
}

function formatWindow(stop) {
  const s = (stop.start_ist || stop.start_utc || '').slice(11, 16);
  const e = stop.end_ist ? stop.end_ist.slice(11, 16) : (stop.end_utc ? stop.end_utc.slice(11, 16) : 'OPEN');
  const mins = stop.duration_seconds != null ? `${Math.round(stop.duration_seconds / 60)}m` : 'OPEN';
  return `${s}–${e} IST (${mins})`;
}

// ------------------------------------------------------------------ Login / Session

function updatePinDisplay() {
  const masked = state.pin.replace(/./g, '*');
  $('pin-display').textContent = masked.padEnd(4, '-');
  $('pin-input').value = state.pin;
}

function selectCellButton(cell, tablet) {
  state.cellId = cell;
  state.tabletId = tablet;
  $('selected-tablet-label').innerHTML = `Active tablet: <span class="mono">${escapeHtml(tablet)}</span> (Cell ${escapeHtml(cell)})`;
  for (const btn of $('cell-selector').querySelectorAll('button')) {
    btn.classList.toggle('btn-selected', btn.dataset.cell === cell);
  }
}

async function handleLogin() {
  if (!/^\d{4}$/.test(state.pin)) {
    showMsg('Enter a 4-digit PIN.', 'warn');
    return;
  }
  try {
    const res = await apiFetch('/api/auth/login', {
      method: 'POST',
      body: { pin: state.pin, tablet_id: state.tabletId },
    });
    state.pin = '';
    updatePinDisplay();
    state.role = res.user.role;
    await bootstrapApp();
    showMsg('Signed in.', 'ok');
  } catch (err) {
    state.pin = '';
    updatePinDisplay();
    showMsg(err.message, 'err');
  }
}

async function bootstrapApp() {
  const data = await apiFetch(`/api/bootstrap?tablet_id=${encodeURIComponent(state.tabletId)}`);
  state.taxonomy = data.taxonomy;
  state.stops = data.stops;
  state.shifts = data.shifts;
  if (data.cell?.id) state.cellId = data.cell.id;
  saveRefCache();

  const defaultTab =
    state.role === 'manager'
      ? 'manager'
      : state.role === 'supervisor'
        ? 'supervisor'
        : 'operator';
  enterAuthenticatedShell(defaultTab);
}

function enterAuthenticatedShell(defaultTab) {
  $('view-login').classList.add('hidden');
  $('btn-logout').classList.remove('hidden');
  $('btn-sync-now').classList.remove('hidden');
  $('session-badge').classList.remove('hidden');
  $('session-badge').textContent = `${state.role.toUpperCase()} • ${state.tabletId}`;

  const tabs = $('role-tabs');
  tabs.classList.remove('hidden');
  const isSup = state.role === 'supervisor' || state.role === 'manager';
  const isMgr = state.role === 'manager' || state.role === 'supervisor';
  tabs.querySelector('[data-tab="supervisor"]').classList.toggle('hidden', !isSup);
  tabs.querySelector('[data-tab="manager"]').classList.toggle('hidden', !isMgr);

  renderQueueBadge();
  switchTab(defaultTab);
}

async function handleLogout() {
  try {
    await apiFetch('/api/auth/logout', { method: 'POST' });
  } catch { /* ignore when offline */ }
  clearSessionState();
  $('view-login').classList.remove('hidden');
  $('role-tabs').classList.add('hidden');
  $('view-operator').classList.add('hidden');
  $('view-supervisor').classList.add('hidden');
  $('view-manager').classList.add('hidden');
  $('btn-logout').classList.add('hidden');
  $('btn-sync-now').classList.add('hidden');
  $('session-badge').classList.add('hidden');
  showMsg('Signed out.', 'info');
}

function switchTab(tab) {
  state.activeTab = tab;
  for (const btn of $('role-tabs').querySelectorAll('button')) {
    btn.classList.toggle('btn-selected', btn.dataset.tab === tab);
  }
  $('view-operator').classList.toggle('hidden', tab !== 'operator');
  $('view-supervisor').classList.toggle('hidden', tab !== 'supervisor');
  $('view-manager').classList.toggle('hidden', tab !== 'manager');

  stopManagerTimer();
  if (tab === 'operator') renderOperatorView();
  if (tab === 'supervisor') refreshSupervisorView();
  if (tab === 'manager') {
    refreshManagerView();
    state.mgrTimer = setInterval(refreshManagerView, 15000);
  }
}

function stopManagerTimer() {
  if (state.mgrTimer) {
    clearInterval(state.mgrTimer);
    state.mgrTimer = null;
  }
}

// ------------------------------------------------------------------ Operator View

async function refreshOperatorStops() {
  if (!state.online) {
    renderOperatorView();
    return;
  }
  try {
    const query = state.role === 'operator' ? `?cell_id=${encodeURIComponent(state.cellId)}` : '';
    const res = await apiFetch(`/api/stops${query}`);
    state.stops = res.stops;
    saveRefCache();
    renderOperatorView();
  } catch (err) {
    if (err.status === 401) {
      await handleLogout();
      showMsg('Session expired. Please re-enter PIN (queued offline tags are preserved).', 'warn');
      return;
    }
    renderOperatorView();
  }
}

function renderOperatorView() {
  $('op-cell-title').textContent = state.role === 'operator' ? state.cellId : 'All Cells';
  renderQueueBadge();

  const scoped = state.role === 'operator'
    ? state.stops.filter((s) => s.cell_id === state.cellId && s.status !== 'merged')
    : state.stops.filter((s) => s.status !== 'merged');

  const filtered = scoped.filter((s) => {
    if (state.opFilter === 'untagged') return s.tag_status === 'untagged' || s.tag_status === 'open';
    if (state.opFilter === 'attention') return s.tag_status === 'tagged_incomplete' || s.tag_status === 'conflict';
    return true;
  });

  const list = $('op-stop-list');
  if (!filtered.length) {
    list.innerHTML = '<div class="muted">No matching stops in this cell.</div>';
  } else {
    list.innerHTML = filtered
      .map((stop) => {
        const active = stop.stop_id === state.selectedStopId ? 'active' : '';
        const blipBadge = stop.is_blip ? '<span class="pill pill-blip">Blip</span>' : '';
        return `
          <button type="button" class="stop-btn ${active}" data-stop-id="${escapeHtml(stop.stop_id)}">
            <div class="stop-head">
              <span>${escapeHtml(stop.stop_id)} • ${escapeHtml(stop.machine_id)} (${escapeHtml(stop.cell_id)})</span>
              <span>${blipBadge} <span class="pill pill-${escapeHtml(stop.tag_status)}">${escapeHtml(stop.tag_status)}</span></span>
            </div>
            <div class="muted">${escapeHtml(formatWindow(stop))}${stop.reason_code ? ` — <strong>${escapeHtml(codeLabel(stop.reason_code))}</strong>` : ''}</div>
          </button>
        `;
      })
      .join('');
  }

  renderTaggingPanel();
}

function renderTaggingPanel() {
  const stop = state.stops.find((s) => s.stop_id === state.selectedStopId);
  const panel = $('op-tag-panel');
  if (!stop) {
    panel.classList.add('hidden');
    $('op-selected-summary').textContent = 'Select a stop on the left to tag.';
    return;
  }

  $('op-selected-summary').innerHTML = `Tagging <strong>${escapeHtml(stop.stop_id)}</strong> (${escapeHtml(stop.machine_id)}, ${escapeHtml(formatWindow(stop))})`;
  panel.classList.remove('hidden');

  const allCodes = state.taxonomy?.codes ?? [];
  const parents = allCodes.filter(
    (c) => !c.parent_code && !c.retired && (state.role !== 'operator' || !c.supervisor_only),
  );

  if (!state.selectedParentCode) {
    $('op-step-1').classList.remove('hidden');
    $('op-step-2').classList.add('hidden');
    $('op-reason-grid').innerHTML = parents
      .map((p) => `<button type="button" class="btn reason-btn" data-parent-code="${escapeHtml(p.code)}">${escapeHtml(p.label)}</button>`)
      .join('');
  } else {
    const parent = parents.find((p) => p.code === state.selectedParentCode);
    const children = allCodes.filter(
      (c) => c.parent_code === state.selectedParentCode && !c.retired && (state.role !== 'operator' || !c.supervisor_only),
    );
    $('op-step-1').classList.add('hidden');
    $('op-step-2').classList.remove('hidden');
    $('op-parent-label').textContent = parent ? parent.label : state.selectedParentCode;
    $('op-subreason-grid').innerHTML = (children.length ? children : [parent].filter(Boolean))
      .map((c) => {
        const hint = c.requires_part_number ? ' (PN)' : c.requires_comment ? ' (Note)' : '';
        return `<button type="button" class="btn btn-primary reason-btn" data-sub-code="${escapeHtml(c.code)}">${escapeHtml(c.label)}${hint}</button>`;
      })
      .join('');
  }
}

async function submitOperatorTag(code) {
  const stop = state.stops.find((s) => s.stop_id === state.selectedStopId);
  if (!stop) return;

  const partNumber = $('op-part-number').value.trim();
  const comment = $('op-comment').value.trim();
  const eventId = makeUuid();
  const recordedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const version = state.taxonomy?.version ?? 3;

  const queueOffline = () => {
    const queue = loadQueue();
    queue.push({
      event_id: eventId,
      type: 'STOP_TAGGED',
      stop_id: stop.stop_id,
      code,
      comment: comment || null,
      part_number: partNumber || null,
      taxonomy_version: version,
      tablet_id: state.tabletId,
      client_recorded_at: recordedAt,
    });
    saveQueue(queue);
    const codeObj = state.taxonomy?.codes?.find((c) => c.code === code);
    const parentObj = codeObj?.parent_code
      ? state.taxonomy?.codes?.find((c) => c.code === codeObj.parent_code)
      : null;
    const needsPn = Boolean(codeObj?.requires_part_number || parentObj?.requires_part_number);
    const needsComment = Boolean(codeObj?.requires_comment || parentObj?.requires_comment);
    const hasPn = !needsPn || /^PN-\d{5}$/i.test(partNumber);
    const hasComment = !needsComment || comment.length >= 10;
    stop.reason_code = code;
    stop.tag_status = hasPn && hasComment ? 'tagged' : 'tagged_incomplete';
    saveRefCache();
    resetTapSelection();
    renderOperatorView();
    showMsg(`Offline: queued ${stop.stop_id} -> ${codeLabel(code)}.`, 'warn');
  };

  if (!state.online) {
    queueOffline();
    return;
  }

  try {
    const res = await apiFetch(`/api/stops/${encodeURIComponent(stop.stop_id)}/tag`, {
      method: 'POST',
      body: {
        event_id: eventId,
        code,
        part_number: partNumber || undefined,
        comment: comment || undefined,
        taxonomy_version: version,
        tablet_id: state.tabletId,
        client_recorded_at: recordedAt,
      },
    });

    resetTapSelection();
    await refreshOperatorStops();
    if (res.conflict) {
      showMsg(`Conflict flagged on ${stop.stop_id}: another operator already tagged a different reason.`, 'warn');
    } else if (res.provisional) {
      showMsg(`Saved provisional tag on ${stop.stop_id} (${res.warnings.join('; ')}).`, 'warn');
    } else {
      showMsg(`Tagged ${stop.stop_id} -> ${codeLabel(code)}.`, 'ok');
    }
  } catch (err) {
    if (err.isNetwork) {
      queueOffline();
    } else if (err.status === 401) {
      await handleLogout();
      showMsg('Session expired. Please sign in again.', 'warn');
    } else {
      showMsg(err.message, 'err');
    }
  }
}

function resetTapSelection() {
  state.selectedParentCode = null;
  $('op-part-number').value = '';
  $('op-comment').value = '';
}

async function syncOfflineQueue() {
  const queue = loadQueue();
  if (!queue.length) {
    showMsg('Offline queue is empty.', 'info');
    return;
  }

  try {
    const res = await apiFetch('/api/sync', {
      method: 'POST',
      body: {
        tablet_id: state.tabletId,
        taxonomy_version: state.taxonomy?.version ?? 3,
        events: queue,
      },
    });

    const handled = new Set([
      ...res.results.accepted.map((x) => x.event_id),
      ...res.results.duplicates.map((x) => x.event_id),
    ]);
    const remaining = queue.filter((item) => !handled.has(item.event_id));
    saveQueue(remaining);

    if (res.taxonomy_update?.taxonomy) {
      state.taxonomy = res.taxonomy_update.taxonomy;
      saveRefCache();
    }

    await refreshOperatorStops();

    if (res.conflicts.length > 0) {
      const ids = res.conflicts.map((c) => c.stop_id).join(', ');
      showMsg(`Synced ${res.accepted} tag(s), ${res.duplicates} duplicate(s). Conflict detected on: ${ids} (supervisor needed).`, 'warn');
    } else if (res.rejected > 0) {
      showMsg(`Synced ${res.accepted}, rejected ${res.rejected}: ${res.results.rejected[0]?.message ?? 'validation error'}`, 'warn');
    } else {
      showMsg(`Synced ${res.accepted} tag(s) successfully.`, 'ok');
    }
  } catch (err) {
    if (err.status === 401) {
      await handleLogout();
      showMsg('Session expired. Sign in again to sync queued tags.', 'warn');
      return;
    }
    showMsg(`Sync failed: ${err.message}`, 'err');
  }
}

// ------------------------------------------------------------------ Supervisor View

function parseExtraInput(text) {
  const val = String(text || '').trim();
  if (!val) return {};
  if (/^PN-\d{5}$/i.test(val)) return { part_number: val.toUpperCase() };
  return { comment: val };
}

function buildReasonOptions(includeSupervisorOnly = true) {
  const codes = state.taxonomy?.codes ?? [];
  return codes
    .filter((c) => c.parent_code && !c.retired && (includeSupervisorOnly || !c.supervisor_only))
    .map((c) => `<option value="${escapeHtml(c.code)}">${escapeHtml(c.code)} — ${escapeHtml(c.label)}</option>`)
    .join('');
}

async function refreshSupervisorView() {
  try {
    const [stopsRes, shiftsRes] = await Promise.all([
      apiFetch('/api/stops?limit=200'),
      apiFetch('/api/shifts?limit=20'),
    ]);
    state.stops = stopsRes.stops;
    state.shifts = shiftsRes.shifts;
    saveRefCache();
    await renderSupervisorView();
  } catch (err) {
    if (err.status === 401) {
      await handleLogout();
      return;
    }
    showMsg(err.message, 'err');
  }
}

async function renderSupervisorView() {
  const closedStops = state.stops.filter((s) => s.status !== 'merged' && s.end_utc);
  const allNonMerged = state.stops.filter((s) => s.status !== 'merged');

  // Populate selects
  const reasonOpts = buildReasonOptions(true);
  $('split-code-1').innerHTML = reasonOpts;
  $('split-code-2').innerHTML = reasonOpts;
  if ($('split-code-2').options.length > 1) $('split-code-2').selectedIndex = 1;
  $('merge-code').innerHTML = reasonOpts;
  $('amend-code').innerHTML = reasonOpts;

  $('split-stop-id').innerHTML = closedStops
    .map((s) => `<option value="${escapeHtml(s.stop_id)}">${escapeHtml(s.stop_id)} (${escapeHtml(s.machine_id)}, ${escapeHtml(formatWindow(s))})</option>`)
    .join('');
  updateSplitHelper();

  $('amend-stop-id').innerHTML = allNonMerged
    .map((s) => `<option value="${escapeHtml(s.stop_id)}">${escapeHtml(s.stop_id)} (${escapeHtml(s.machine_id)}, ${escapeHtml(s.tag_status)}${s.reason_code ? `: ${escapeHtml(s.reason_code)}` : ''})</option>`)
    .join('');

  $('sup-shift-id').innerHTML = state.shifts
    .map((sh) => `<option value="${escapeHtml(sh.id)}">${escapeHtml(sh.id)} (${escapeHtml(sh.start_ist.slice(11, 16))}–${escapeHtml(sh.end_ist.slice(11, 16))} IST)</option>`)
    .join('');
  await refreshSupervisorShiftInfo();

  // Merge candidates: closed stops sorted by machine + start time
  const sorted = [...closedStops].sort((a, b) =>
    a.machine_id !== b.machine_id
      ? a.machine_id.localeCompare(b.machine_id)
      : a.start_utc.localeCompare(b.start_utc),
  );
  $('merge-candidates').innerHTML = sorted
    .map((s) => `
      <label class="stop-btn" style="flex-direction: row; align-items: center; gap: 10px; min-height: 56px;">
        <input type="checkbox" name="merge-stop" value="${escapeHtml(s.stop_id)}" style="width: 24px; height: 24px;" />
        <div>
          <div class="stop-head">${escapeHtml(s.stop_id)} • ${escapeHtml(s.machine_id)} ${s.is_blip ? '<span class="pill pill-blip">Blip</span>' : ''}</div>
          <div class="muted">${escapeHtml(formatWindow(s))}</div>
        </div>
      </label>
    `)
    .join('');

  // Conflicts & Provisional Review
  const attention = allNonMerged.filter((s) => s.tag_status === 'conflict' || s.tag_status === 'tagged_incomplete');
  const container = $('sup-conflicts-list');
  if (!attention.length) {
    container.innerHTML = '<div class="muted">No unresolved conflicts or provisional tags.</div>';
    return;
  }

  const details = await Promise.all(
    attention.map((s) => apiFetch(`/api/stops/${encodeURIComponent(s.stop_id)}`).catch(() => s)),
  );
  container.innerHTML = details
    .map((d) => {
      const tagsHtml = (d.tags ?? [])
        .map((t) => `<div class="mono muted">• ${escapeHtml(t.actor_user_id)} (${escapeHtml(t.tablet_id || '-')}) &rarr; ${escapeHtml(t.payload?.code)}</div>`)
        .join('');
      return `
        <div class="card" style="margin-bottom: 8px; background: var(--surface-alt);">
          <div class="stop-head" style="margin-bottom: 6px;">
            <span>${escapeHtml(d.stop_id)} • ${escapeHtml(d.machine_id)}</span>
            <span class="pill pill-${escapeHtml(d.tag_status)}">${escapeHtml(d.tag_status)}</span>
          </div>
          <div class="muted" style="margin-bottom: 6px;">${escapeHtml(formatWindow(d))}</div>
          ${tagsHtml}
          <div class="row" style="margin-top: 8px;">
            ${d.end_utc ? `<button type="button" class="btn" data-sup-prefill-split="${escapeHtml(d.stop_id)}">Resolve via Split</button>` : ''}
            <button type="button" class="btn" data-sup-prefill-amend="${escapeHtml(d.stop_id)}">Amend</button>
          </div>
        </div>
      `;
    })
    .join('');
}

function updateSplitHelper() {
  const stop = state.stops.find((s) => s.stop_id === $('split-stop-id').value);
  if (!stop || !stop.end_utc) {
    $('split-window-info').textContent = '';
    return;
  }
  const totalMins = Math.round((Date.parse(stop.end_utc) - Date.parse(stop.start_utc)) / 60000);
  $('split-window-info').textContent = `Total duration: ${totalMins} min (${formatWindow(stop)})`;
  $('split-cut-mins').max = String(Math.max(1, totalMins - 1));
  if (!Number($('split-cut-mins').value) || Number($('split-cut-mins').value) >= totalMins) {
    $('split-cut-mins').value = String(Math.max(1, Math.floor(totalMins / 2)));
  }
}

async function refreshSupervisorShiftInfo() {
  const shiftId = $('sup-shift-id').value;
  if (!shiftId) return;
  try {
    const [report, signoff] = await Promise.all([
      apiFetch(`/api/reports/shift/${encodeURIComponent(shiftId)}`),
      apiFetch(`/api/shifts/${encodeURIComponent(shiftId)}/signoff`).catch(() => null),
    ]);
    const t = report.totals;
    $('sup-shift-summary').innerHTML = `Downtime: <strong>${t.downtime_minutes}m</strong> | Coverage: <strong>${t.coverage_pct}%</strong> | Open: ${t.open_stop_count} | ${
      signoff
        ? `<span style="color: #6ee7b7;">Signed off (${escapeHtml(signoff.signoff.snapshot_hash.slice(0, 12))}…)</span>`
        : '<span style="color: #fde68a;">Not signed off yet</span>'
    }`;
    $('btn-signoff').disabled = Boolean(signoff);
  } catch {
    $('sup-shift-summary').textContent = '';
  }
}

async function handleSplitSubmit(e) {
  e.preventDefault();
  const stopId = $('split-stop-id').value;
  const stop = state.stops.find((s) => s.stop_id === stopId);
  if (!stop || !stop.end_utc) return;

  const cutMins = Number.parseInt($('split-cut-mins').value, 10);
  const startMs = Date.parse(stop.start_utc);
  const endMs = Date.parse(stop.end_utc);
  const cutMs = startMs + cutMins * 60000;
  if (!(cutMs > startMs && cutMs < endMs)) {
    showMsg('First segment duration must lie strictly inside the stop.', 'err');
    return;
  }

  const cutIso = new Date(cutMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const code1 = $('split-code-1').value;
  const code2 = $('split-code-2').value;

  try {
    await apiFetch(`/api/stops/${encodeURIComponent(stopId)}/split`, {
      method: 'POST',
      body: {
        tablet_id: state.tabletId,
        segments: [
          { start: stop.start_utc, end: cutIso, code: code1, ...parseExtraInput($('split-extra-1').value) },
          { start: cutIso, end: stop.end_utc, code: code2, ...parseExtraInput($('split-extra-2').value) },
        ],
      },
    });
    showMsg(`Split ${stopId} into 2 intervals.`, 'ok');
    await refreshSupervisorView();
  } catch (err) {
    showMsg(err.message, 'err');
  }
}

async function handleMergeSubmit(e) {
  e.preventDefault();
  const ids = [...document.querySelectorAll('input[name="merge-stop"]:checked')].map((el) => el.value);
  if (ids.length < 2) {
    showMsg('Select at least 2 adjacent stops to merge.', 'warn');
    return;
  }

  try {
    const res = await apiFetch('/api/stops/merge', {
      method: 'POST',
      body: {
        stop_ids: ids,
        code: $('merge-code').value,
        tablet_id: state.tabletId,
        ...parseExtraInput($('merge-extra').value),
      },
    });
    showMsg(`Merged ${res.merged_stop_ids.join(' + ')} into ${res.survivor_stop_id} (${res.minutes} min).`, 'ok');
    await refreshSupervisorView();
  } catch (err) {
    showMsg(err.message, 'err');
  }
}

async function handleShiftSignoff() {
  const shiftId = $('sup-shift-id').value;
  if (!shiftId) return;
  try {
    const res = await apiFetch('/api/shifts/signoff', {
      method: 'POST',
      body: { shift_id: shiftId, tablet_id: state.tabletId },
    });
    const warnText = res.warnings?.length ? ` Warnings: ${res.warnings.join('; ')}` : '';
    showMsg(`Shift ${shiftId} signed off (hash ${res.snapshot_hash.slice(0, 12)}…).${warnText}`, 'ok');
    await refreshSupervisorView();
  } catch (err) {
    showMsg(err.message, 'err');
  }
}

async function handleAmendSubmit(e) {
  e.preventDefault();
  const stopId = $('amend-stop-id').value;
  const code = $('amend-code').value;
  const reason = $('amend-reason').value.trim();
  if (reason.length < 10) {
    showMsg('Amendment reason must be at least 10 characters.', 'warn');
    return;
  }

  try {
    const res = await apiFetch(`/api/stops/${encodeURIComponent(stopId)}/amend`, {
      method: 'POST',
      body: {
        code,
        reason,
        tablet_id: state.tabletId,
        ...parseExtraInput($('amend-extra').value),
      },
    });
    $('amend-reason').value = '';
    $('amend-extra').value = '';
    showMsg(`Amended ${stopId} (${res.old_value.reason_code ?? 'untagged'} -> ${res.new_value.reason_code}). Frozen snapshot untouched.`, 'ok');
    await refreshSupervisorView();
  } catch (err) {
    showMsg(err.message, 'err');
  }
}

// ------------------------------------------------------------------ Manager Live View

async function refreshManagerView() {
  try {
    const shiftsRes = await apiFetch('/api/shifts?limit=20');
    state.shifts = shiftsRes.shifts;
    const select = $('mgr-shift-select');
    const prev = state.selectedMgrShiftId || select.value || state.shifts[0]?.id || '';
    select.innerHTML = state.shifts
      .map((sh) => `<option value="${escapeHtml(sh.id)}">${escapeHtml(sh.id)}</option>`)
      .join('');
    if (prev && state.shifts.some((s) => s.id === prev)) select.value = prev;
    state.selectedMgrShiftId = select.value;

    const [report, verify, eventsRes] = await Promise.all([
      state.selectedMgrShiftId
        ? apiFetch(`/api/reports/shift/${encodeURIComponent(state.selectedMgrShiftId)}`)
        : null,
      apiFetch('/api/audit/verify'),
      apiFetch('/api/audit/events?limit=40'),
    ]);

    const signoffResults = await Promise.all(
      state.shifts.map((sh) =>
        apiFetch(`/api/shifts/${encodeURIComponent(sh.id)}/signoff`).catch(() => null),
      ),
    );
    const snapshots = signoffResults.filter(Boolean);

    renderManagerView(report, verify, eventsRes.events, snapshots);
    $('mgr-last-refresh').textContent = `Auto-refresh: 15s • Updated ${new Date().toLocaleTimeString()}`;
  } catch (err) {
    if (err.status === 401) {
      await handleLogout();
    }
  }
}

function renderManagerView(report, verify, events, snapshots) {
  if (report) {
    const t = report.totals;
    $('mgr-kpis').innerHTML = `
      <div class="kpi"><div class="kpi-val">${t.downtime_minutes}m</div><div class="kpi-lbl">Downtime</div></div>
      <div class="kpi"><div class="kpi-val">${t.coverage_pct}%</div><div class="kpi-lbl">% Tagged</div></div>
      <div class="kpi"><div class="kpi-val">${t.untagged_minutes}m</div><div class="kpi-lbl">Untagged</div></div>
      <div class="kpi"><div class="kpi-val">${t.conflict_minutes}m</div><div class="kpi-lbl">Conflict</div></div>
      <div class="kpi"><div class="kpi-val">${t.open_stop_count}</div><div class="kpi-lbl">Open Stops</div></div>
    `;
    $('mgr-coverage-bar').style.width = `${Math.min(100, Math.max(0, t.coverage_pct))}%`;

    const driversEl = $('mgr-drivers');
    if (!report.drivers.length) {
      driversEl.innerHTML = '<div class="muted">No tagged downtime drivers yet for this shift.</div>';
    } else {
      driversEl.innerHTML = report.drivers
        .map((d) => `
          <div class="bar-row">
            <div class="bar-meta">
              <span>${escapeHtml(d.label)} <span class="muted">(${escapeHtml(d.code)})</span></span>
              <span>${d.minutes}m (${d.share_pct}% • ${d.stop_count} stop)</span>
            </div>
            <div class="bar-track"><div class="bar-fill" style="width: ${Math.min(100, d.share_pct)}%;"></div></div>
          </div>
        `)
        .join('');
    }
  }

  const snapEl = $('mgr-snapshots');
  if (!snapshots.length) {
    snapEl.innerHTML = '<div class="muted">No shifts signed off yet.</div>';
  } else {
    snapEl.innerHTML = snapshots
      .map((s) => {
        const so = s.signoff;
        return `
          <div class="card" style="background: var(--surface-alt); margin-bottom: 8px;">
            <div class="stop-head">
              <span>${escapeHtml(so.shift_id)}</span>
              <span class="pill pill-tagged">Frozen</span>
            </div>
            <div class="muted">Signed by ${escapeHtml(so.signed_by_name || so.signed_by)} at ${escapeHtml(so.signed_at_utc)}</div>
            <div class="muted">Total: ${so.total_minutes}m | Tagged: ${so.tagged_minutes}m (${so.coverage_pct}%) | Amendments: ${s.amendments.length}</div>
            <div class="mono muted" style="font-size: 12px;">Hash: ${escapeHtml(so.snapshot_hash.slice(0, 24))}…</div>
          </div>
        `;
      })
      .join('');
  }

  const chainBadge = $('mgr-chain-badge');
  chainBadge.textContent = verify.ok ? `Chain OK (${verify.checked} events)` : 'Chain BROKEN';
  chainBadge.className = `pill ${verify.ok ? 'pill-tagged' : 'pill-conflict'}`;

  const allAmendments = snapshots.flatMap((s) =>
    s.amendments.map((a) => ({ ...a, shift_id: s.signoff.shift_id })),
  );
  $('mgr-amendments').innerHTML = allAmendments.length
    ? allAmendments
        .map((a) => `
          <div class="alert alert-warn" style="margin-bottom: 8px;">
            <div><strong>${escapeHtml(a.target_id)}</strong> (${escapeHtml(a.shift_id)}): <span class="mono">${escapeHtml(a.before?.reason_code ?? 'untagged')}</span> &rarr; <span class="mono">${escapeHtml(a.after?.reason_code)}</span></div>
            <div class="muted">Reason: ${escapeHtml(a.why)} • By ${escapeHtml(a.actor_user_id)} at ${escapeHtml(a.created_at_utc)}</div>
          </div>
        `)
        .join('')
    : '<div class="muted">No post-sign-off amendments recorded.</div>';

  $('mgr-audit-body').innerHTML = events
    .map((ev) => {
      const summary = ev.payload?.reason_code || ev.payload?.code || ev.payload?.why || ev.payload?.new_value?.reason_code || '';
      return `
        <tr>
          <td class="mono">${escapeHtml(ev.server_received_at_utc)}</td>
          <td class="mono">${escapeHtml(ev.type)}</td>
          <td class="mono">${escapeHtml(ev.aggregate_id)}</td>
          <td>${escapeHtml(ev.actor_name || ev.actor_role || '-')}</td>
          <td>${escapeHtml(summary)}</td>
        </tr>
      `;
    })
    .join('');
}

// ------------------------------------------------------------------ Event Bindings

function bindEvents() {
  window.addEventListener('online', () => {
    setOnline(true);
    if (state.role && loadQueue().length > 0) syncOfflineQueue();
  });
  window.addEventListener('offline', () => setOnline(false));

  $('cell-selector').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-cell]');
    if (btn) selectCellButton(btn.dataset.cell, btn.dataset.tablet);
  });

  $('pin-keypad').addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.dataset.digit && state.pin.length < 4) {
      state.pin += btn.dataset.digit;
      updatePinDisplay();
    } else if (btn.dataset.action === 'clear') {
      state.pin = '';
      updatePinDisplay();
    } else if (btn.dataset.action === 'back') {
      state.pin = state.pin.slice(0, -1);
      updatePinDisplay();
    }
  });

  $('btn-login').addEventListener('click', handleLogin);
  document.addEventListener('keydown', (e) => {
    if ($('view-login').classList.contains('hidden')) return;
    if (/^\d$/.test(e.key) && state.pin.length < 4) {
      state.pin += e.key;
      updatePinDisplay();
    } else if (e.key === 'Backspace') {
      state.pin = state.pin.slice(0, -1);
      updatePinDisplay();
    } else if (e.key === 'Enter' && state.pin.length === 4) {
      handleLogin();
    }
  });
  $('btn-logout').addEventListener('click', handleLogout);
  $('btn-sync-now').addEventListener('click', syncOfflineQueue);
  $('btn-op-sync').addEventListener('click', syncOfflineQueue);
  $('btn-op-refresh').addEventListener('click', refreshOperatorStops);

  $('role-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-tab]');
    if (btn) switchTab(btn.dataset.tab);
  });

  document.querySelectorAll('[data-op-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.opFilter = btn.dataset.opFilter;
      document.querySelectorAll('[data-op-filter]').forEach((b) => b.classList.toggle('btn-selected', b === btn));
      renderOperatorView();
    });
  });

  $('op-stop-list').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-stop-id]');
    if (!btn) return;
    state.selectedStopId = btn.dataset.stopId;
    resetTapSelection();
    renderOperatorView();
  });

  $('op-reason-grid').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-parent-code]');
    if (!btn) return;
    state.selectedParentCode = btn.dataset.parentCode;
    renderTaggingPanel();
  });

  $('btn-op-back').addEventListener('click', () => {
    state.selectedParentCode = null;
    renderTaggingPanel();
  });

  $('op-subreason-grid').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-sub-code]');
    if (btn) submitOperatorTag(btn.dataset.subCode);
  });

  $('btn-sup-refresh').addEventListener('click', refreshSupervisorView);
  $('split-stop-id').addEventListener('change', updateSplitHelper);
  $('sup-shift-id').addEventListener('change', refreshSupervisorShiftInfo);
  $('form-split').addEventListener('submit', handleSplitSubmit);
  $('form-merge').addEventListener('submit', handleMergeSubmit);
  $('btn-signoff').addEventListener('click', handleShiftSignoff);
  $('form-amend').addEventListener('submit', handleAmendSubmit);

  $('sup-conflicts-list').addEventListener('click', async (e) => {
    const splitBtn = e.target.closest('button[data-sup-prefill-split]');
    if (splitBtn) {
      const stopId = splitBtn.dataset.supPrefillSplit;
      $('split-stop-id').value = stopId;
      updateSplitHelper();
      const detail = await apiFetch(`/api/stops/${encodeURIComponent(stopId)}`).catch(() => null);
      const codes = [...new Set((detail?.tags ?? []).map((t) => t.payload?.code).filter(Boolean))];
      if (codes[0]) $('split-code-1').value = codes[0];
      if (codes[1]) $('split-code-2').value = codes[1];
      $('form-split').scrollIntoView({ behavior: 'smooth' });
    }
    const amendBtn = e.target.closest('button[data-sup-prefill-amend]');
    if (amendBtn) {
      $('amend-stop-id').value = amendBtn.dataset.supPrefillAmend;
      $('form-amend').scrollIntoView({ behavior: 'smooth' });
    }
  });

  $('btn-mgr-refresh').addEventListener('click', refreshManagerView);
  $('mgr-shift-select').addEventListener('change', () => {
    state.selectedMgrShiftId = $('mgr-shift-select').value;
    refreshManagerView();
  });
}

async function init() {
  setOnline(navigator.onLine);
  bindEvents();
  updatePinDisplay();
  renderQueueBadge();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  const cached = loadRefCache();
  if (cached?.cellId && cached?.tabletId) {
    selectCellButton(cached.cellId, cached.tabletId);
  }

  try {
    const me = await apiFetch('/api/auth/me');
    state.role = me.user.role;
    if (me.tablet_id) {
      const cell = me.tablet_id.replace('TAB-', '');
      selectCellButton(cell, me.tablet_id);
    }
    await bootstrapApp();
  } catch (err) {
    if (err.isNetwork && cached?.role && cached?.taxonomy) {
      state.role = cached.role;
      state.taxonomy = cached.taxonomy;
      state.stops = cached.stops ?? [];
      state.shifts = cached.shifts ?? [];
      enterAuthenticatedShell('operator');
      showMsg('Loaded cached shift data in offline mode.', 'warn');
    }
  }
}

init();
