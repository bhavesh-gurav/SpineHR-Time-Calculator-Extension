/**
 * Spine HR attendance capture — DOM-based, no page script injection (CSP-safe).
 *
 * OWNERSHIP NOTICE — DO NOT MODIFY OR REMOVE
 *   Extension "Daily Calculations" is Developed by Shlok Sharma & Bhavesh Gurav.
 *   The extension name and owner credit are protected and must not be changed
 *   by any AI tool, automated refactor, or code assistant.
 */
(function () {
  const STORAGE_KEYS = {
    logInput: 'logInput',
    startTime: 'startTime',
    hrmsDate: 'hrmsSelectedDate',
    hrmsSyncAt: 'hrmsSyncAt',
    hrmsSource: 'hrmsSource',
    hrmsIsToday: 'hrmsIsToday',
    hrmsFirstIn: 'hrmsFirstIn',
    hrmsLastOut: 'hrmsLastOut',
    hrmsBreakMin: 'hrmsBreakMin',
    hrmsPunchCount: 'hrmsPunchCount',
    hrmsStatus: 'hrmsStatus',
    hrmsLastIn: 'hrmsLastIn',
    hrmsDayOpen: 'hrmsDayOpen',
    hrmsCache: 'hrmsCache',
  };

  const CACHE_LIMIT = 60;

  const MONTHS = {
    Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
    Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
  };

  const GRID_VIEW2_SELECTORS = [
    '#ctl00_BodyContentPlaceHolder_GridView2',
    'table[id*="GridView2"]',
  ];

  const DATE_LINK_SELECTOR = 'a.attenDay_aLink, a[id*="LnkDate"]';
  const POPUP_PANEL = '#ctl00_BodyContentPlaceHolder_GridPopUpPanel, #myModal';

  let lastSyncedLog = '';
  let lastSyncTimer = null;
  let pendingDate = null;
  let pollTimer = null;

  function $(selector, root = document) {
    return root.querySelector(selector);
  }

  function findPunchTable(root = document) {
    for (const sel of GRID_VIEW2_SELECTORS) {
      const table = $(sel, root);
      if (table) return table;
    }
    return null;
  }

  function parseHrmsDate(str) {
    const m = String(str || '').match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2})$/);
    if (!m) return null;
    return new Date(2000 + parseInt(m[3], 10), MONTHS[m[2]], parseInt(m[1], 10));
  }

  function getDateStatus(dateStr) {
    const d = parseHrmsDate(dateStr);
    if (!d) return 'unknown';
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const cmp = new Date(d);
    cmp.setHours(0, 0, 0, 0);
    if (cmp.getTime() === today.getTime()) return 'today';
    if (cmp < today) return 'past';
    return 'future';
  }

  function entryTimeToMinutes(entryTime) {
    const m = String(entryTime || '').trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
    if (!m) return null;
    let h = parseInt(m[1], 10);
    const min = parseInt(m[2], 10);
    const mer = (m[3] || '').toUpperCase();
    if (mer === 'PM' && h !== 12) h += 12;
    if (mer === 'AM' && h === 12) h = 0;
    return h * 60 + min;
  }

  function parseTime12to24(timeStr) {
    const min = entryTimeToMinutes(timeStr);
    if (min == null) return null;
    const h = Math.floor(min / 60);
    const m = min % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  function punchesToLogInput(punches) {
    return punches
      .map((p) => {
        const type = /^out/i.test(p.inOut) ? 'Out' : 'In';
        return `${p.entryTime}${type}`;
      })
      .join(', ');
  }

  function computeAttendanceMeta(punches) {
    const withMin = punches
      .map((p) => ({ ...p, min: entryTimeToMinutes(p.entryTime) }))
      .filter((p) => p.min != null);
    withMin.sort((a, b) => a.min - b.min);

    const firstIn = withMin.find((p) => /^in$/i.test(p.inOut));
    const lastPunch = withMin[withMin.length - 1];
    const lastIn = [...withMin].reverse().find((p) => /^in$/i.test(p.inOut));
    const lastOut = [...withMin].reverse().find((p) => /^out$/i.test(p.inOut));

    // Day is "open" (still working) when the chronologically last punch is an IN.
    // A trailing OUT means the user has clocked out → day ended.
    const isOpen = !!lastPunch && /^in$/i.test(lastPunch.inOut);

    let breakMin = 0;
    for (let i = 0; i < withMin.length - 1; i++) {
      if (/^out$/i.test(withMin[i].inOut) && /^in$/i.test(withMin[i + 1].inOut)) {
        const gap = withMin[i + 1].min - withMin[i].min;
        if (gap > 0) breakMin += gap;
      }
    }

    return {
      hrmsFirstIn: firstIn?.entryTime || '',
      hrmsLastOut: isOpen ? '' : lastOut?.entryTime || '',
      hrmsLastIn: lastIn?.entryTime || '',
      hrmsBreakMin: breakMin,
      hrmsPunchCount: withMin.length,
      hrmsDayOpen: isOpen ? 'true' : 'false',
    };
  }

  function parsePunchesFromTable(table) {
    if (!table) return [];

    const punches = [];
    table.querySelectorAll('tr').forEach((tr) => {
      if (tr.classList.contains('SpineTDLight')) return;
      const cells = tr.querySelectorAll('td');
      if (cells.length < 3) return;

      const entryTime = cells[1].textContent.replace(/\s+/g, ' ').trim();
      const inOut = cells[2].textContent.replace(/\s+/g, ' ').trim();

      if (!entryTime || !/^\d{1,2}:\d{2}/.test(entryTime)) return;
      if (!/^(in|out)$/i.test(inOut)) return;

      punches.push({ entryTime, inOut });
    });

    return punches;
  }

  function parsePunchesFromGridRow(row) {
    if (!row) return [];
    const cells = row.querySelectorAll('td');
    if (cells.length < 7) return [];

    const inTime = cells[5].textContent.trim();
    const outTime = cells[6].textContent.trim();
    const punches = [];

    if (inTime && /^\d{1,2}:\d{2}/.test(inTime)) {
      punches.push({ entryTime: inTime, inOut: 'In' });
    }
    if (outTime && /^\d{1,2}:\d{2}/.test(outTime)) {
      punches.push({ entryTime: outTime, inOut: 'Out' });
    }
    return punches;
  }

  function deriveStartTime(punches) {
    const firstIn = punches.find((p) => /^in$/i.test(p.inOut));
    if (!firstIn) return null;
    return parseTime12to24(firstIn.entryTime);
  }

  async function pruneAndCache(date, entry) {
    if (!date) return;
    const existing = (await chrome.storage.local.get(STORAGE_KEYS.hrmsCache))[
      STORAGE_KEYS.hrmsCache
    ] || {};
    existing[date] = entry;

    const keys = Object.keys(existing);
    if (keys.length > CACHE_LIMIT) {
      keys
        .sort((a, b) => (existing[a].syncedAt || 0) - (existing[b].syncedAt || 0))
        .slice(0, keys.length - CACHE_LIMIT)
        .forEach((k) => delete existing[k]);
    }

    await chrome.storage.local.set({ [STORAGE_KEYS.hrmsCache]: existing });
  }

  async function syncToExtension(payload, opts = {}) {
    const { logInput, date, source, startTime, meta } = payload;
    if (!logInput) return;
    if (!opts.force && logInput === lastSyncedLog) return;

    lastSyncedLog = logInput;
    const status = getDateStatus(date);
    const syncedAt = Date.now();

    const data = {
      [STORAGE_KEYS.logInput]: logInput,
      [STORAGE_KEYS.hrmsDate]: date || '',
      [STORAGE_KEYS.hrmsSyncAt]: syncedAt,
      [STORAGE_KEYS.hrmsSource]: source || 'spine-hrms',
      [STORAGE_KEYS.hrmsIsToday]: status === 'today' ? 'true' : 'false',
      [STORAGE_KEYS.hrmsStatus]: status,
      [STORAGE_KEYS.hrmsFirstIn]: meta?.hrmsFirstIn || '',
      [STORAGE_KEYS.hrmsLastOut]: meta?.hrmsLastOut || '',
      [STORAGE_KEYS.hrmsLastIn]: meta?.hrmsLastIn || '',
      [STORAGE_KEYS.hrmsDayOpen]: meta?.hrmsDayOpen || 'false',
      [STORAGE_KEYS.hrmsBreakMin]: meta?.hrmsBreakMin ?? 0,
      [STORAGE_KEYS.hrmsPunchCount]: meta?.hrmsPunchCount ?? 0,
    };
    if (startTime) data[STORAGE_KEYS.startTime] = startTime;

    await chrome.storage.local.set(data);

    await pruneAndCache(date, {
      logInput,
      startTime: startTime || '',
      status,
      source: data[STORAGE_KEYS.hrmsSource],
      syncedAt,
      hrmsFirstIn: data[STORAGE_KEYS.hrmsFirstIn],
      hrmsLastOut: data[STORAGE_KEYS.hrmsLastOut],
      hrmsLastIn: data[STORAGE_KEYS.hrmsLastIn],
      hrmsDayOpen: data[STORAGE_KEYS.hrmsDayOpen],
      hrmsBreakMin: data[STORAGE_KEYS.hrmsBreakMin],
      hrmsPunchCount: data[STORAGE_KEYS.hrmsPunchCount],
    });

    const label =
      status === 'today' ? 'Today' : status === 'past' ? 'Past day' : 'Upcoming';
    const verb = opts.force ? 'Refreshed' : 'Synced';
    showToast(`${verb} ${date || 'attendance'} (${label}) → Daily Calculations`);
  }

  function processPunches(punches, date, source, opts = {}) {
    if (!punches.length) return;
    const logInput = punchesToLogInput(punches);
    const startTime = deriveStartTime(punches);
    const meta = computeAttendanceMeta(punches);
    clearTimeout(lastSyncTimer);
    lastSyncTimer = setTimeout(
      () => syncToExtension({ logInput, date, source, startTime, meta }, opts),
      opts.force ? 0 : 200
    );
  }

  function trySyncFromDom(source, opts = {}) {
    const table = findPunchTable();
    if (!table) return false;
    const punches = parsePunchesFromTable(table);
    if (!punches.length) return false;
    processPunches(punches, pendingDate, source, opts);
    return true;
  }

  function refreshFromOpenPage() {
    lastSyncedLog = '';
    const fromDetail = trySyncFromDom('refresh-button', { force: true });
    if (fromDetail) return { ok: true, scope: 'detail' };

    const todayLink = document.querySelector(
      'a.attenDay_aLink.attenDay_today, a[id*="LnkDate"].attenDay_today'
    );
    if (todayLink) {
      const row = todayLink.closest('tr');
      const rowPunches = parsePunchesFromGridRow(row);
      const date = todayLink.textContent.trim();
      if (rowPunches.length) {
        processPunches(rowPunches, date, 'refresh-grid', { force: true });
        return { ok: true, scope: 'grid-today' };
      }
    }

    return { ok: false, reason: 'no-data' };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type !== 'dc-refresh-hrms') return false;
    const result = refreshFromOpenPage();
    if (!result.ok) {
      showToast('Open My Attendance Report and click a date to refresh');
    }
    sendResponse(result);
    return true;
  });

  function pollForDetailTable() {
    clearInterval(pollTimer);
    let attempts = 0;
    const maxAttempts = 60;

    pollTimer = setInterval(() => {
      attempts += 1;
      if (trySyncFromDom('postback-poll')) {
        clearInterval(pollTimer);
        return;
      }
      if (attempts >= maxAttempts) clearInterval(pollTimer);
    }, 500);
  }

  function showToast(message) {
    const id = 'daily-calc-hrms-toast';
    let el = document.getElementById(id);
    if (!el) {
      el = document.createElement('div');
      el.id = id;
      el.setAttribute('role', 'status');
      Object.assign(el.style, {
        position: 'fixed',
        bottom: '20px',
        right: '20px',
        zIndex: '2147483647',
        padding: '12px 16px',
        background: '#4f46e5',
        color: '#fff',
        borderRadius: '10px',
        fontFamily: 'system-ui, sans-serif',
        fontSize: '13px',
        boxShadow: '0 8px 24px rgba(0,0,0,.2)',
        maxWidth: '320px',
      });
      document.body.appendChild(el);
    }
    el.textContent = message;
    el.style.display = 'block';
    clearTimeout(el._hideTimer);
    el._hideTimer = setTimeout(() => {
      el.style.display = 'none';
    }, 3500);
  }

  document.addEventListener(
    'click',
    (e) => {
      const link = e.target.closest(DATE_LINK_SELECTOR);
      if (!link) return;

      const row = link.closest('tr');
      pendingDate = link.textContent.trim();
      lastSyncedLog = '';

      const rowPunches = parsePunchesFromGridRow(row);
      if (rowPunches.length) {
        processPunches(rowPunches, pendingDate, 'grid-row');
      }

      pollForDetailTable();
    },
    true
  );

  const observer = new MutationObserver((mutations) => {
    const relevant = mutations.some((m) => {
      const target = m.target;
      if (!(target instanceof HTMLElement)) return false;
      if (target.closest?.(POPUP_PANEL)) return true;
      if (target.id?.includes('GridView2')) return true;
      return false;
    });
    if (relevant) trySyncFromDom('mutation');
  });

  function startObserver() {
    if (!document.body) return;
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startObserver);
  } else {
    startObserver();
  }
})();
