// Control tab methods — meter board layout
// Each discovered meter gets its own full-featured card.

(function attachControlModule() {
    if (typeof DWMControl === 'undefined') {
        console.error('DWMControl not defined before control module loaded');
        return;
    }

    // ─── Per-meter state factory ──────────────────────────────────────────────

    DWMControl.prototype.createMeterState = function() {
        return {
            nextRequestId: 1,
            serialBuffer: '',
            pollIntervalMs: Number.parseInt(this.config.globalSampleIntervalMs || 60, 10),
            monitorActive: false,
            snapshotScaleMax: 1,
            debugLines: [],
            debugMaxLines: 400,
            history: [],
            historyWindowMs: 30000,
            historyLines: ['avg', 'peak'],
            maxPowerW: 0,           // Range * Element Rating max
            elementRating: 0,
            rangeMultiplier: 2,
            rangeCfg: 1,
            protocolVersion: '2',
            lastSnapshotResponse: null,
            lastSnapshotRaw: null,
            pepHeldPeakW: 0,
            pepHoldUntilTs: 0,
            lastKnownBrightness: null,
            identifyInProgress: false,
            elementProfileMenuOpen: false,
            resumePollingAfterElementProfile: false,
            topControlEditingId: null,
            cfgDraftEval: null,
            cfgDraftEtype: null,
            gaugeAnim: null,
            // null = not chosen this session; _resolveMeterCardLayout falls back to the
            // saved pref, then 'dual'. A 'dual' default here used to mask a saved layout.
            cardLayout: null,
        };
    };

    const METER_CARD_LAYOUTS = new Set(['dual', 'single-L', 'single-R', 'wide-left', 'wide-right', 'stacked']);

    // Effective card layout: this session's choice (state) -> saved pref -> 'dual'.
    DWMControl.prototype._resolveMeterCardLayout = function(record) {
        if (!record) return 'dual';
        const fromState = record.state?.cardLayout;
        if (METER_CARD_LAYOUTS.has(fromState)) return fromState;
        const fromPrefs = this.config?.meterCards?.[record.key]?.cardLayout;
        if (METER_CARD_LAYOUTS.has(fromPrefs)) return fromPrefs;
        return 'dual';
    };

    // Copy saved per-card view prefs onto a (new) meter state object.
    DWMControl.prototype._seedMeterStateFromPrefs = function(key, state) {
        if (!state) return state;
        const prefs = this.config?.meterCards?.[key] || {};
        if (prefs.viewMode === 'meters' || prefs.viewMode === 'history') state.viewMode = prefs.viewMode;
        if (METER_CARD_LAYOUTS.has(prefs.cardLayout)) state.cardLayout = prefs.cardLayout;
        if (Number.isFinite(prefs.historyWindowMs) && prefs.historyWindowMs > 0) state.historyWindowMs = prefs.historyWindowMs;
        if (Array.isArray(prefs.historyLines) && prefs.historyLines.length > 0) state.historyLines = [...prefs.historyLines];
        return state;
    };

    DWMControl.prototype._renderElementOptions = function(selectedValue) {
        const selected = Math.max(1, Math.min(8, Number.parseInt(selectedValue, 10) || 1));
        const options = [];
        for (let i = 1; i <= 8; i += 1) {
            options.push(`<option value="${i}"${i === selected ? ' selected' : ''}>Element ${i}</option>`);
        }
        return options.join('');
    };

    DWMControl.prototype._renderElementTypeOptions = function(selectedType) {
        const active = String(selectedType || '30ua').toLowerCase();
        const options = ['30ua', '100ua'];
        return options.map(t => `<option value="${t}"${active === t ? ' selected' : ''}>${t}</option>`).join('');
    };

    DWMControl.prototype._renderElementProfileOptions = function(record, selectedValue) {
        const selected = Math.max(1, Math.min(8, Number.parseInt(selectedValue, 10) || 1));
        const profiles = Array.isArray(record?.elementProfiles) ? record.elementProfiles : [];
        if (!profiles.length) {
            return this._renderElementOptions(selected);
        }

        return profiles.map(profile => {
            const elem = Number.parseInt(profile.elem, 10);
            const rating = Number.parseFloat(profile.eval);
            const type = String(profile.etype || '--').toLowerCase();
            const elemSafe = Number.isFinite(elem) ? elem : 1;
            const { scaled, unit } = this.scalePower(rating);
            const digits = Math.abs(scaled) >= 100 ? 0 : (Math.abs(scaled) >= 10 ? 1 : 2);
            const ratingStr = Number.isFinite(rating) ? `${scaled.toFixed(digits)} ${unit}` : '--';
            const label = `Element ${elemSafe} - ${ratingStr} - ${type}`;
            const isSel = elemSafe === selected;
            return `<option value="${elemSafe}"${isSel ? ' selected' : ''}>${this.escapeHtml(label)}</option>`;
        }).join('');
    };

    // Returns a palette object that adapts to the current light/dark theme.
    DWMControl.prototype._getCanvasPalette = function() {
        const dark = document.documentElement.getAttribute('data-theme') !== 'light';
        return dark ? {
            bg:           '#0b0f18',
            bgGrad1:      '#0b0f18',
            bgGrad2:      '#111827',
            plotBg:       'rgba(0,0,0,0.18)',
            border:       'rgba(255,255,255,0.12)',
            needle:       '#f1f5f9',
            pivotOuter:   '#cbd5e1',
            pivotMid:     '#1e293b',
            pivotInner:   '#94a3b8',
            digBg:        'rgba(0,0,0,0.45)',
            digSep:       'rgba(255,255,255,0.05)',
            readout:      '#f8fafc',
            tickMaj:      'rgba(255,255,255,0.95)',
            tickMin:      'rgba(255,255,255,0.45)',
            tickFine:     'rgba(255,255,255,0.22)',
            divider:      'rgba(255,255,255,0.7)',
            gridLine:     'rgba(255,255,255,0.08)',
            gridLineFaint:'rgba(255,255,255,0.06)',
            axisLabel:    'rgba(255,255,255,0.7)',
            axisLabelFaint:'rgba(255,255,255,0.65)',
            noData:       'rgba(255,255,255,0.35)',
            plotBorder:   'rgba(255,255,255,0.18)',
            zones: [
                { from: 0,    to: 0.60, dim: '#14532d', bright: '#16a34a' },
                { from: 0.60, to: 0.80, dim: '#78350f', bright: '#d97706' },
                { from: 0.80, to: 1.00, dim: '#7f1d1d', bright: '#ef4444' },
            ],
            zoneLabel: p => p >= 0.80 ? '#fca5a5' : p >= 0.60 ? '#fde68a' : '#86efac',
            zoneColor:  p => p >= 0.80 ? '#f87171' : p >= 0.60 ? '#fbbf24' : '#4ade80',
            histColors: { inst:'#a78bfa', avg:'#4a9eff', peak:'#f08030', max:'#f43f5e', min:'#34d399', dev:'#fbbf24' },
        } : {
            bg:           '#f0f4f8',
            bgGrad1:      '#e8edf2',
            bgGrad2:      '#dde3ea',
            plotBg:       '#e5e7eb',
            border:       'rgba(0,0,0,0.12)',
            needle:       '#1e293b',
            pivotOuter:   '#475569',
            pivotMid:     '#f1f5f9',
            pivotInner:   '#64748b',
            digBg:        'rgba(0,0,0,0.06)',
            digSep:       'rgba(0,0,0,0.08)',
            readout:      '#0f172a',
            tickMaj:      'rgba(0,0,0,0.80)',
            tickMin:      'rgba(0,0,0,0.35)',
            tickFine:     'rgba(0,0,0,0.18)',
            divider:      'rgba(0,0,0,0.45)',
            gridLine:     'rgba(0,0,0,0.20)',
            gridLineFaint:'rgba(0,0,0,0.13)',
            axisLabel:    'rgba(0,0,0,0.65)',
            axisLabelFaint:'rgba(0,0,0,0.55)',
            noData:       'rgba(0,0,0,0.30)',
            plotBorder:   'rgba(0,0,0,0.18)',
            zones: [
                { from: 0,    to: 0.60, dim: '#bbf7d0', bright: '#16a34a' },
                { from: 0.60, to: 0.80, dim: '#fef08a', bright: '#ca8a04' },
                { from: 0.80, to: 1.00, dim: '#fecaca', bright: '#dc2626' },
            ],
            zoneLabel: p => p >= 0.80 ? '#b91c1c' : p >= 0.60 ? '#92400e' : '#166534',
            zoneColor:  p => p >= 0.80 ? '#dc2626' : p >= 0.60 ? '#d97706' : '#16a34a',
            histColors: { inst:'#7c3aed', avg:'#2563eb', peak:'#ea580c', max:'#e11d48', min:'#059669', dev:'#d97706' },
        };
    };

    DWMControl.prototype._getGlobalGaugeSmoothing = function() {
        const raw = Number.parseInt(this.config?.globalGaugeSmoothingPct, 10);
        if (!Number.isFinite(raw)) return 85;
        return Math.max(0, Math.min(95, raw));
    };

    DWMControl.prototype._getBoardLayout = function() {
        const valid = ['column', 'auto-fit', 'grid-2', 'grid-3', 'grid-4'];
        const v = this.config.boardLayout;
        return valid.includes(v) ? v : 'grid-2';
    };

    DWMControl.prototype._applyBoardLayout = function(layout, persist) {
        const valid = ['column', 'auto-fit', 'grid-2', 'grid-3', 'grid-4'];
        if (!valid.includes(layout)) return;
        const board = document.getElementById('meter-board');
        if (board) board.dataset.boardLayout = layout;
        if (persist !== false) {
            this.config.boardLayout = layout;
            this.saveConfig();
        }
        requestAnimationFrame(() => this._repaintAllCanvases());
    };

    DWMControl.prototype._parseElementProfiles = function(response) {
        const profiles = [];
        for (let i = 1; i <= 8; i += 1) {
            const evalW = Number.parseFloat(response?.[`e${i}v`]);
            const etype = String(response?.[`e${i}t`] || '30ua').toLowerCase();
            profiles.push({
                elem: i,
                eval: Number.isFinite(evalW) ? evalW : 0,
                etype: etype || '30ua',
            });
        }
        return profiles;
    };

    DWMControl.prototype._getAllowedElementRatings = function() {
        const ratings = [];
        const seeds = [1, 2.5, 5];
        for (let exp = -2; exp <= 5; exp += 1) {
            const mult = Math.pow(10, exp);
            seeds.forEach(seed => {
                const value = Number.parseFloat((seed * mult).toPrecision(10));
                if (value >= 0.01 && value <= 500000) ratings.push(value);
            });
        }
        return [...new Set(ratings)].sort((a, b) => a - b);
    };

    DWMControl.prototype._renderElementRatingOptions = function(selectedValue) {
        const selected = Number.parseFloat(selectedValue);
        const ratings = this._getAllowedElementRatings();
        return ratings.map(value => {
            const isSel = Number.isFinite(selected) && Math.abs(value - selected) <= Math.max(1e-9, value * 1e-9);
            const { scaled, unit } = this.scalePower(value);
            const digits = Math.abs(scaled) >= 100 ? 0 : (Math.abs(scaled) >= 10 ? 1 : 2);
            return `<option value="${value}"${isSel ? ' selected' : ''}>${scaled.toFixed(digits)} ${unit}</option>`;
        }).join('');
    };

    DWMControl.prototype._renderPepHoldOptions = function(selectedMs) {
        const selected = Number.isFinite(selectedMs) ? Math.max(0, Math.min(2000, selectedMs)) : 1000;
        const options = [];
        for (let ms = 0; ms <= 2000; ms += 100) {
            const sec = (ms / 1000).toFixed(1);
            const label = `${sec} s`;
            options.push(`<option value="${ms}"${ms === selected ? ' selected' : ''}>${label}</option>`);
        }
        return options.join('');
    };

    // Convert a meter key to a safe DOM ID segment (e.g. "usbmodem:1234" → "usbmodem-1234")
    // Text from a meter or from another computer (a name, a key, a firmware string) is data,
    // never markup: everything that goes into an HTML string passes through here.
    DWMControl.prototype.escapeHtml = function(text) {
        return String(text == null ? '' : text).replace(/[&<>"'`]/g, (c) => (
            { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }[c]
        ));
    };

    DWMControl.prototype.meterSafeId = function(key) {
        return key.replace(/[^a-zA-Z0-9]/g, '-');
    };

    // Get a scoped DOM element for a specific meter card
    DWMControl.prototype.getMeterEl = function(key, suffix) {
        return document.getElementById(`meter-${this.meterSafeId(key)}-${suffix}`);
    };

    // Every card the board holds, which is every card that can be dragged.
    const BOARD_CARDS = '.meter-card, .swr-card, .gain-card';

    // ─── Board rendering ──────────────────────────────────────────────────────

    DWMControl.prototype.renderDeviceControlUI = function() {
        const panel = document.getElementById('control-panel');
        if (!panel) return;
        const boardLayout = this._getBoardLayout();
        // App-wide settings (refresh rate, layout, logging, accessibility) live in the
        // Settings dialog (renderer/modules/settings.js). "Add SWR / Return Loss Card" is in
        // the Edit menu (menu-add-swr-card) and in Settings > Control > Cards; "Add Gain Card"
        // is in Settings only.
        // Only this computer's own window can pair with another Meter Host.
        const canAddHost = typeof this._pairedAvailable === 'function' && this._pairedAvailable();
        panel.innerHTML = `
            <div class="meter-page-shell" id="meter-page-shell">
                <div class="meter-page-main">
                    <div class="meter-board-bar" id="meter-board-bar"${canAddHost ? '' : ' hidden'}>
                        <button type="button" class="btn btn-secondary btn-small" id="board-add-host">+ Add a Meter Host</button>
                    </div>
                    <div class="meter-board" id="meter-board">
                        <div class="meter-board-empty" id="meter-board-empty">
                            <p>No DWM meters detected.</p>
                            <p class="muted">Connect a DWM V2 via USB — the board will populate automatically.</p>
                            <p class="muted"${canAddHost ? '' : ' hidden'}>Or show the meters of another computer running DWM Control:</p>
                            <p${canAddHost ? '' : ' hidden'}><button type="button" class="btn btn-primary" id="board-empty-add-host">Add a Meter Host</button></p>
                            <p class="muted">To add an SWR / Return Loss card, use the Edit menu or Settings › Control. To add a Gain card, use Settings › Control.</p>
                        </div>
                    </div>
                </div>
            </div>
        `;

        for (const id of ['board-add-host', 'board-empty-add-host']) {
            document.getElementById(id)?.addEventListener('click', () => this.openAddHost?.());
        }
        this._applyBoardLayout(boardLayout, false);
        this._initDragDrop();
        this._setupCanvasResizeObserver();
    };

    // ─── Drag-and-drop card ordering ──────────────────────────────────────────

    DWMControl.prototype._cardTokenFromElement = function(el) {
      if (!el) return null;
      if (el.classList.contains('meter-card') && el.dataset.meterKey) return `meter:${el.dataset.meterKey}`;
      if (el.classList.contains('swr-card') && el.dataset.swrId) return `swr:${el.dataset.swrId}`;
      if (el.classList.contains('gain-card') && el.dataset.gainId) return `gain:${el.dataset.gainId}`;
      return null;
    };

    DWMControl.prototype._persistBoardOrderFromDom = function(board) {
      const cardEls = [...board.querySelectorAll(BOARD_CARDS)];
      const boardOrder = cardEls.map(el => this._cardTokenFromElement(el)).filter(Boolean);
      const meterOrder = cardEls
        .filter(el => el.classList.contains('meter-card') && el.dataset.meterKey)
        .map(el => el.dataset.meterKey);

      this.config.boardCardOrder = boardOrder;
      this.config.meterCardOrder = meterOrder;
      this.saveConfig();
    };

    DWMControl.prototype._initDragDrop = function() {
        const board = document.getElementById('meter-board');
        if (!board) return;

      let dragSrcToken = null;
        let dragSrcEl  = null;
      let dragArmedEl = null;

      // Arm dragging only when pointer starts on a drag handle.
      board.addEventListener('pointerdown', (e) => {
        const target = e.target;
        if (!(target instanceof Element)) {
          dragArmedEl = null;
          return;
        }
        const handle = target.closest('.meter-drag-handle');
        dragArmedEl = handle ? handle.closest(BOARD_CARDS) : null;
      });

        board.addEventListener('dragstart', (e) => {
        const target = e.target;
        if (!(target instanceof Element)) { e.preventDefault(); return; }

        const card = target.closest(BOARD_CARDS);
            if (!card) return;

        // Only start drag when this card was armed from its drag handle.
        if (dragArmedEl !== card) { e.preventDefault(); return; }

        dragSrcToken = this._cardTokenFromElement(card);
        if (!dragSrcToken) { e.preventDefault(); return; }
            dragSrcEl  = card;
            card.classList.add('meter-card-dragging');
            e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', dragSrcToken);
        });

        board.addEventListener('dragend', () => {
            if (dragSrcEl) dragSrcEl.classList.remove('meter-card-dragging');
            board.querySelectorAll('.meter-card-drag-over').forEach(el =>
                el.classList.remove('meter-card-drag-over')
            );
            dragSrcToken = null;
            dragSrcEl  = null;
        dragArmedEl = null;
        });

        board.addEventListener('dragover', (e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            const target = e.target.closest(BOARD_CARDS);
            board.querySelectorAll('.meter-card-drag-over').forEach(el =>
                el.classList.remove('meter-card-drag-over')
            );
            if (target && target !== dragSrcEl) {
                target.classList.add('meter-card-drag-over');
            }
        });

        board.addEventListener('dragleave', (e) => {
            if (!board.contains(e.relatedTarget)) {
                board.querySelectorAll('.meter-card-drag-over').forEach(el =>
                    el.classList.remove('meter-card-drag-over')
                );
            }
        });

        board.addEventListener('drop', (e) => {
            e.preventDefault();
          const target = e.target.closest(BOARD_CARDS);
          if (!target || !dragSrcEl || !dragSrcToken) return;
          if (target === dragSrcEl) return;

          // Swap source/target card positions in-place.
          const placeholder = document.createElement('div');
          board.replaceChild(placeholder, dragSrcEl);
          board.replaceChild(dragSrcEl, target);
          board.replaceChild(target, placeholder);

          this._persistBoardOrderFromDom(board);
        });
    };

    DWMControl.prototype.refreshMeterBoard = function() {
        const board = document.getElementById('meter-board');
        if (!board) return;

      const lockUntil = Number(this._boardInteractionLockUntil) || 0;
      if (Date.now() < lockUntil) return;

      // The host's list of meters can change at any time; avoid reordering/reinserting cards while the
      // user is interacting with layout selectors, which can close the dropdown.
      const activeEl = document.activeElement;
      const isEditingBoardControl =
        activeEl instanceof Element &&
        board.contains(activeEl) && (
          activeEl.matches('select, input, textarea') ||
          activeEl.classList.contains('meter-layout-select') ||
          activeEl.dataset?.swrField === 'cardLayout'
        );
      if (isEditingBoardControl) {
        this._boardInteractionLockUntil = Date.now() + 900;
        return;
      }

      // Keep card DOM stable while a detail dialog is open; a redraw
      // can otherwise disturb the modal's internal scroll position.
      const openDetailDialog = board.querySelector('.meter-detail-dialog[open]');
      if (openDetailDialog) {
        this._boardInteractionLockUntil = Date.now() + 1200;
        return;
      }

        const meterOrder = Array.isArray(this.config.meterCardOrder) ? this.config.meterCardOrder : [];
        const swrCards = Array.isArray(this.config.swrCards) ? this.config.swrCards : [];
        const swrCardMap = new Map(swrCards.map(cfg => [cfg.id, cfg]));
        const swrRegistry = this._getSwrRegistry();

        const gainCards = Array.isArray(this.config.gainCards) ? this.config.gainCards : [];
        const gainCardMap = new Map(gainCards.map(cfg => [cfg.id, cfg]));

        // Global board order holds every kind of card: meter:<key> / swr:<id> / gain:<id>
        let boardOrder = Array.isArray(this.config.boardCardOrder) ? [...this.config.boardCardOrder] : [];
        if (boardOrder.length === 0) {
          boardOrder = [
            ...meterOrder.map(key => `meter:${key}`),
            ...swrCards.map(cfg => `swr:${cfg.id}`),
            ...gainCards.map(cfg => `gain:${cfg.id}`),
          ];
        }

        // Keep order complete (append new items) without dropping temporarily-missing meters.
        for (const key of meterOrder) {
          const token = `meter:${key}`;
          if (!boardOrder.includes(token)) boardOrder.push(token);
        }
        for (const cfg of swrCards) {
          const token = `swr:${cfg.id}`;
          if (!boardOrder.includes(token)) boardOrder.push(token);
        }

        for (const cfg of gainCards) {
          const token = `gain:${cfg.id}`;
          if (!boardOrder.includes(token)) boardOrder.push(token);
        }

        // Prune removed SWR and Gain cards from board order.
        boardOrder = boardOrder.filter(token => {
          if (token.startsWith('swr:')) return swrCardMap.has(token.slice(4));
          if (token.startsWith('gain:')) return gainCardMap.has(token.slice(5));
          return true;
        });

        const prevBoardOrder = Array.isArray(this.config.boardCardOrder) ? this.config.boardCardOrder : [];
        const nextMeterOrder = boardOrder
          .filter(token => token.startsWith('meter:'))
          .map(token => token.slice(6));
        const prevMeterOrder = Array.isArray(this.config.meterCardOrder) ? this.config.meterCardOrder : [];
        const boardOrderChanged = JSON.stringify(prevBoardOrder) !== JSON.stringify(boardOrder);
        const meterOrderChanged = JSON.stringify(prevMeterOrder) !== JSON.stringify(nextMeterOrder);

        this.config.boardCardOrder = boardOrder;

        const emptyEl = document.getElementById('meter-board-empty');

        // Remove DOM cards whose sources no longer exist.
        board.querySelectorAll('.meter-card').forEach(el => {
          if (!this.meterRegistry.has(el.dataset.meterKey)) el.remove();
        });
        board.querySelectorAll('.swr-card').forEach(el => {
          if (!swrCardMap.has(el.dataset.swrId)) el.remove();
        });
        board.querySelectorAll('.gain-card').forEach(el => {
          if (!gainCardMap.has(el.dataset.gainId)) el.remove();
        });

        // With other Meter Hosts paired, or Sites made, the cards are grouped under headings
        // (renderer/modules/paired-hosts.js). Otherwise the board is as it always was.
        const sections = typeof this._boardSections === 'function' ? this._boardSections() : null;
        const sequence = sections ? this._boardSequence(sections, boardOrder) : boardOrder.map(token => ({ token }));
        const headings = new Set(sequence.filter(entry => entry.section).map(entry => entry.section.id));
        board.querySelectorAll('.board-section').forEach(el => {
          if (!headings.has(el.dataset.sectionId)) el.remove();
        });

        // Build/refresh cards in configured mixed order.
        sequence.forEach(({ token, section }, index) => {
          if (section) {
            const html = this._boardSectionHtml(section);
            let headEl = [...board.querySelectorAll('.board-section')].find(el => el.dataset.sectionId === section.id);
            if (!headEl || headEl.dataset.drawn !== html) {
              const wrapper = document.createElement('div');
              wrapper.innerHTML = html;
              const fresh = wrapper.firstElementChild;
              fresh.dataset.drawn = html;
              if (headEl) headEl.replaceWith(fresh);
              headEl = fresh;
            }
            board.insertBefore(headEl, board.children[index] || null);
            return;
          }

          if (token.startsWith('meter:')) {
            const key = token.slice(6);
            const record = this.meterRegistry.get(key);
            if (!record) return;

            let created = false;
            let cardEl = board.querySelector(`.meter-card[data-meter-key="${CSS.escape(key)}"]`);
            if (!cardEl) {
              const html = this.renderMeterCard(record);
              const wrapper = document.createElement('div');
              wrapper.innerHTML = html;
              cardEl = wrapper.firstElementChild;
              created = true;
            } else {
              this.updateMeterCardUI(key);
            }

            board.insertBefore(cardEl, board.children[index] || null);

            // Apply the effective layout (state -> saved pref -> dual) once the new card is
            // in the board. The markup already carries data-layout, and the CSS hides the
            // unused panel from it, so this also covers a record that has no state yet.
            if (created) {
              const layout = this._resolveMeterCardLayout(record);
              if (record.state && !record.state.cardLayout) record.state.cardLayout = layout;
              if (layout !== 'dual') this._setMeterCardLayout(record.key, layout);
            }
            return;
          }

          if (token.startsWith('swr:')) {
            const id = token.slice(4);
            const cfg = swrCardMap.get(id);
            if (!cfg) return;

            let swrRec = swrRegistry.get(id);
            if (!swrRec) {
              const state = this.createSwrCardState();
              if (Number.isFinite(cfg.historyWindowMs) && cfg.historyWindowMs > 0) state.historyWindowMs = cfg.historyWindowMs;
              if (cfg.viewMode === 'history' || cfg.viewMode === 'gauges') state.viewMode = cfg.viewMode;
              if (typeof cfg.cardLayout === 'string' && cfg.cardLayout) state.cardLayout = cfg.cardLayout;
              swrRec = {
                id:        cfg.id,
                fwdKey:    cfg.fwdKey    || null,
                refKey:    cfg.refKey    || null,
                fwdMetric: cfg.fwdMetric || 'avg',
                refMetric: cfg.refMetric || 'avg',
                state,
              };
              swrRegistry.set(id, swrRec);
            } else {
              swrRec.fwdKey    = cfg.fwdKey    || null;
              swrRec.refKey    = cfg.refKey    || null;
              swrRec.fwdMetric = cfg.fwdMetric || 'avg';
              swrRec.refMetric = cfg.refMetric || 'avg';
              if (!swrRec.state) swrRec.state = this.createSwrCardState();
              if (Number.isFinite(cfg.historyWindowMs) && cfg.historyWindowMs > 0) swrRec.state.historyWindowMs = cfg.historyWindowMs;
              if (cfg.viewMode === 'history' || cfg.viewMode === 'gauges') swrRec.state.viewMode = cfg.viewMode;
              if (typeof cfg.cardLayout === 'string' && cfg.cardLayout) swrRec.state.cardLayout = cfg.cardLayout;
            }

            const sid = this.swrSafeId(id);
            let created = false;
            let cardEl = document.getElementById(`swr-card-${sid}`);
            if (!cardEl) {
              const html = this.renderSwrCard(swrRec);
              const wrapper = document.createElement('div');
              wrapper.innerHTML = html;
              cardEl = wrapper.firstElementChild;
              created = true;
            }

            board.insertBefore(cardEl, board.children[index] || null);

            if (created && swrRec.state?.cardLayout && swrRec.state.cardLayout !== 'both') {
              this._setSwrCardLayout(id, swrRec.state.cardLayout);
            }
            return;
          }

          if (token.startsWith('gain:')) {
            const cfg = gainCardMap.get(token.slice(5));
            if (!cfg) return;
            let cardEl = document.getElementById(`gain-card-${this.swrSafeId(cfg.id)}`);
            if (!cardEl) {
              const wrapper = document.createElement('div');
              wrapper.innerHTML = this.renderGainCard(cfg);
              cardEl = wrapper.firstElementChild;
            }
            board.insertBefore(cardEl, board.children[index] || null);
            // A Meter may have come, gone or been renamed since the last reading.
            this._refreshGainMeterSelects(cfg);
            this._updateGainCard(cfg);
          }
        });

        // A card the headings leave out (another Site, while one is shown at a time) stays
        // in the board, out of sight, so that it keeps its readings and its place.
        const shown = new Set(sequence.filter(entry => entry.token).map(entry => entry.token));
        board.querySelectorAll(BOARD_CARDS).forEach(el => {
          const token = this._cardTokenFromElement(el);
          const hide = Boolean(sections) && Boolean(token) && !shown.has(token);
          if (Boolean(el.hidden) !== hide) el.hidden = hide;
        });

        // Keep meter-only order synced to the board's current meter sequence.
        this.config.meterCardOrder = nextMeterOrder;

        if (boardOrderChanged || meterOrderChanged) this.saveConfig();

        // Show placeholder only when there are no rendered cards.
        const hasContent = board.querySelector(BOARD_CARDS) !== null;
        if (emptyEl) emptyEl.style.display = hasContent ? 'none' : '';
    };

    // What a screen reader calls a card. A Meter of another Meter Host says so.
    DWMControl.prototype._meterCardLabel = function(record) {
        const name = `Meter ${record.friendlyName || 'DWM V2'}`;
        return record.remoteHost ? `${name}, remote, on ${this._pairedHostName?.(record.remoteHost) || 'another Meter Host'}` : name;
    };

    DWMControl.prototype.renderMeterCard = function(record) {
        const sid = this.meterSafeId(record.key);
      const meterPrefs = this.config?.meterCards?.[record.key] || {};
        const isConnected = record.connectionState === 'connected';
        const connState = record.connectionState || 'available';
        const badgeClass = connState === 'connected' ? 'connected' : (connState === 'disconnected' ? 'disconnected' : (connState === 'not-configured' ? 'not-configured' : 'available'));
        const badgeText  = connState === 'connected' ? 'Connected' : (connState === 'disconnected' ? 'Disconnected' : (connState === 'not-configured' ? 'Not Configured' : (connState === 'updating' ? 'Updating…' : 'Available')));
        // A Meter of another Meter Host says so, on the card and to a screen reader.
        const remoteName = record.remoteHost ? this.escapeHtml(this._pairedHostName?.(record.remoteHost) || 'another Meter Host') : '';
        const portLabel = remoteName ? `On ${remoteName}` : this.escapeHtml(record.portPath || '-');
        const nameLabel = this.escapeHtml(record.friendlyName || 'DWM V2');
        const keyAttr = this.escapeHtml(record.key);
        const uidLabel = record.apiUid || record.fallbackUid || '-';
        const gaugeMetricL = record.gaugeMetricL || 'avg';
        const gaugeMetricR = record.gaugeMetricR || 'peak';
        const gaugeDisplayL = record.gaugeDisplayL || 'gauge';
        const gaugeDisplayR = record.gaugeDisplayR || 'gauge';
        const pepHoldMs = Number.isFinite(record.pepHoldMs) ? Math.max(0, record.pepHoldMs) : 1000;
        const isMonitoring = Boolean(record.state && record.state.monitorActive);
        const selectedElem = Number.parseInt(record.elementId, 10) || 1;
        const selectedEval = Number.isFinite(record.elementRating) && record.elementRating > 0 ? record.elementRating : 100;
        const selectedRangeCfg = (() => {
          const range = this._normalizeRange(record.rangeCfg ?? record.rangeMultiplier);
          if (range) return range.cfg;
          return 1;
        })();
        const selectedEtype = String(record.elementType || '30ua').toLowerCase();
        const histWindowMs = Number.isFinite(record.state?.historyWindowMs)
          ? record.state.historyWindowMs
          : (Number.isFinite(meterPrefs.historyWindowMs) ? meterPrefs.historyWindowMs : 30000);
        const histLines = Array.isArray(record.state?.historyLines)
          ? record.state.historyLines
          : (Array.isArray(meterPrefs.historyLines) && meterPrefs.historyLines.length ? meterPrefs.historyLines : ['avg', 'peak']);
        const cardLayout = this._resolveMeterCardLayout(record);
        const viewMode = record.state?.viewMode || meterPrefs.viewMode || 'meters';
        const HIST_META = [
            { key: 'inst', label: 'INST' },
            { key: 'avg',  label: 'AVG'  },
            { key: 'peak', label: 'PEP'  },
            { key: 'max',  label: 'MAX'  },
            { key: 'min',  label: 'MIN'  },
            { key: 'dev',  label: 'DEV'  },
        ];

        return `
<div class="meter-card${remoteName ? ' meter-card-remote' : ''}" data-meter-key="${keyAttr}" id="meter-card-${sid}" draggable="true" role="region" aria-label="${this.escapeHtml(this._meterCardLabel(record))}">
  <div class="meter-card-header">
    <span class="meter-drag-handle" title="Drag to reorder" aria-hidden="true">&#8942;</span>
    <div class="meter-card-identity" role="heading" aria-level="3">
      <span class="meter-card-name meter-name-editable" id="meter-${sid}-header-name" title="Click to rename">${nameLabel}</span>${remoteName ? `
      <span class="meter-remote-badge" title="This meter is connected to another computer, the Meter Host named ${remoteName}">Remote · ${remoteName}</span>` : ''}
    </div>
    <div class="meter-card-header-right">
      <button id="meter-${sid}-connect-btn" class="btn btn-small meter-connect-btn meter-connect-btn-${connState}" data-meter-action="${isConnected ? 'disconnect' : 'connect'}"${connState === 'updating' ? ' disabled' : ''}>${badgeText}</button>
${remoteName && !this._pairedHostAllows?.(record.remoteHost, 'firmware') ? '' : `      <button id="meter-${sid}-fw-btn" class="btn btn-secondary btn-small meter-fw-btn" data-meter-action="check-updates" ${!isConnected ? 'disabled' : ''}>Check Updates</button>
`}      <button class="btn btn-secondary btn-small" data-meter-action="identify-meter" ${!isConnected ? 'disabled' : ''}>Identify</button>
      <button class="btn btn-secondary btn-small meter-settings-btn" data-meter-action="toggle-cfg" title="Meter configuration" aria-label="Meter configuration" aria-expanded="false">Config</button>
    </div>
  </div>

  <div id="meter-${sid}-fw-update-notice" class="meter-fw-update-notice" style="display:none"></div>
  <div class="meter-fw-update-progress-area">
    <div id="meter-${sid}-fw-progress" class="meter-fw-progress" role="progressbar" aria-label="Firmware update progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" hidden><div id="meter-${sid}-fw-progress-fill" class="meter-fw-progress-fill"></div></div>
    <p id="meter-${sid}-fw-status" class="meter-fw-status" role="status" aria-live="polite" hidden></p>
  </div>

  <div class="meter-live-section" id="meter-${sid}-readings-bar" style="${isConnected ? '' : 'display:none'}">
    <div class="meter-live-toolbar">
      <div class="meter-live-toolbar-left">
        <div class="meter-view-toggle">
          <button class="meter-view-btn${viewMode === 'meters' ? ' active' : ''}" data-meter-action="view-meters">Meters</button>
          <button class="meter-view-btn${viewMode === 'history' ? ' active' : ''}" data-meter-action="view-history">History</button>
        </div>
        <select class="form-select form-select-sm meter-layout-select" data-meter-field="cardLayout" aria-label="Card layout">
          <option value="dual"${cardLayout === 'dual'       ? ' selected' : ''}>Dual Gauges</option>
          <option value="single-L"${cardLayout === 'single-L'   ? ' selected' : ''}>Left Only</option>
          <option value="single-R"${cardLayout === 'single-R'   ? ' selected' : ''}>Right Only</option>
          <option value="wide-left"${cardLayout === 'wide-left'  ? ' selected' : ''}>Wide Left</option>
          <option value="wide-right"${cardLayout === 'wide-right' ? ' selected' : ''}>Wide Right</option>
          <option value="stacked"${cardLayout === 'stacked'    ? ' selected' : ''}>Stacked</option>
        </select>
        <div class="meter-chart-actions" style="${viewMode === 'history' ? '' : 'display:none'}">
                    <button class="btn btn-secondary btn-small" data-meter-action="export-history">Export Data</button>
        </div>
      </div>
    </div>
    <div class="meter-elem-info-bar" id="meter-${sid}-elem-info-bar" style="display:none">
            <div class="meter-elem-inline-group meter-elem-profile-group">
                <label class="meter-elem-inline-label" for="meter-${sid}-cfg-elem">Element Profile</label>
                <select id="meter-${sid}-cfg-elem" class="form-select form-select-sm">${this._renderElementProfileOptions(record, selectedElem)}</select>
            </div>
            <button class="btn btn-secondary btn-small" data-meter-action="refresh-element-profiles" ${!isConnected ? 'disabled' : ''}>Refresh Elements</button>
            <div class="meter-elem-inline-group">
                <label class="meter-elem-inline-label" for="meter-${sid}-cfg-eval">Rating</label>
                <select id="meter-${sid}-cfg-eval" class="form-select form-select-sm">${this._renderElementRatingOptions(selectedEval)}</select>
            </div>
            <div class="meter-elem-inline-group">
                <label class="meter-elem-inline-label" for="meter-${sid}-cfg-etype">Type</label>
                <select id="meter-${sid}-cfg-etype" class="form-select form-select-sm">${this._renderElementTypeOptions(selectedEtype)}</select>
            </div>
            <div class="meter-elem-inline-group">
                <label class="meter-elem-inline-label" for="meter-${sid}-cfg-range">Range</label>
                <select id="meter-${sid}-cfg-range" class="form-select form-select-sm">
                  <option value="0"${selectedRangeCfg === 0 ? ' selected' : ''}>1x</option>
                  <option value="1"${selectedRangeCfg === 1 ? ' selected' : ''}>2x</option>
                  <option value="2"${selectedRangeCfg === 2 ? ' selected' : ''}>4x</option>
                </select>
            </div>
            <button class="btn btn-secondary btn-small" data-meter-action="more-info">More Info</button>
    </div>
    <div class="meter-gauges-view" id="meter-${sid}-gauges-view" data-layout="${cardLayout}" style="${viewMode === 'history' ? 'display:none' : ''}">
      <div class="meter-gauge-radial-pair">
        <div class="meter-gauge-radial-panel">
                    <div class="meter-gauge-panel-controls">
                        <select class="gauge-metric-select" id="meter-${sid}-gauge-metric-L" aria-label="Left gauge metric">
                            <option value="avg"${gaugeMetricL === 'avg' ? ' selected' : ''} title="Average power">AVG</option>
                            <option value="peak"${gaugeMetricL === 'peak' ? ' selected' : ''} title="Peak envelope power">PEP</option>
                            <option value="inst"${gaugeMetricL === 'inst' ? ' selected' : ''} title="Instantaneous power">INST</option>
                            <option value="max"${gaugeMetricL === 'max' ? ' selected' : ''} title="Running maximum">MAX</option>
                            <option value="min"${gaugeMetricL === 'min' ? ' selected' : ''} title="Running minimum">MIN</option>
                            <option value="dev"${gaugeMetricL === 'dev' ? ' selected' : ''} title="Deviation">DEV</option>
                        </select>
                        <select class="gauge-display-select" id="meter-${sid}-gauge-display-L" aria-label="Left gauge display mode">
                            <option value="gauge"${gaugeDisplayL === 'gauge' ? ' selected' : ''}>Gauge</option>
                            <option value="numeric"${gaugeDisplayL === 'numeric' ? ' selected' : ''}>Numeric</option>
                        </select>
                    </div>
          <canvas id="meter-${sid}-gauge-canvas-L" class="meter-gauge-radial-canvas" role="img" aria-label="Left gauge"></canvas>
          <span class="sr-only" id="meter-${sid}-gauge-sr-L"></span>
        </div>
        <div class="meter-gauge-radial-panel">
                    <div class="meter-gauge-panel-controls">
                        <select class="gauge-metric-select" id="meter-${sid}-gauge-metric-R" aria-label="Right gauge metric">
                            <option value="avg"${gaugeMetricR === 'avg' ? ' selected' : ''} title="Average power">AVG</option>
                            <option value="peak"${gaugeMetricR === 'peak' ? ' selected' : ''} title="Peak envelope power">PEP</option>
                            <option value="inst"${gaugeMetricR === 'inst' ? ' selected' : ''} title="Instantaneous power">INST</option>
                            <option value="max"${gaugeMetricR === 'max' ? ' selected' : ''} title="Running maximum">MAX</option>
                            <option value="min"${gaugeMetricR === 'min' ? ' selected' : ''} title="Running minimum">MIN</option>
                            <option value="dev"${gaugeMetricR === 'dev' ? ' selected' : ''} title="Deviation">DEV</option>
                        </select>
                        <select class="gauge-display-select" id="meter-${sid}-gauge-display-R" aria-label="Right gauge display mode">
                            <option value="gauge"${gaugeDisplayR === 'gauge' ? ' selected' : ''}>Gauge</option>
                            <option value="numeric"${gaugeDisplayR === 'numeric' ? ' selected' : ''}>Numeric</option>
                        </select>
                    </div>
          <canvas id="meter-${sid}-gauge-canvas-R" class="meter-gauge-radial-canvas" role="img" aria-label="Right gauge"></canvas>
          <span class="sr-only" id="meter-${sid}-gauge-sr-R"></span>
        </div>
      </div>
    </div>
    <div class="meter-history-view" id="meter-${sid}-history-view" style="${viewMode === 'history' ? '' : 'display:none'}">
      <div class="meter-history-toolbar">
        <div class="meter-history-legend" id="meter-${sid}-history-legend">
          ${HIST_META.map(({ key, label }) => {
              const checked  = histLines.includes(key);
              const atMax    = histLines.length >= 4;
              const disabled = !checked && atMax;
              return `<label class="meter-hist-line-toggle meter-hist-${key}${checked ? ' active' : ''}${disabled ? ' disabled' : ''}" data-metric="${key}">` +
                     `<input type="checkbox" class="meter-history-line-check" id="meter-${sid}-history-line-${key}" data-metric="${key}"${checked ? ' checked' : ''}${disabled ? ' disabled' : ''}> ${label}` +
                     `</label>`;
          }).join('')}
        </div>
        <div class="meter-range-frame">
          <span class="meter-range-label">Time</span>
          <select class="meter-history-range-select" id="meter-${sid}-history-range" aria-label="History time window">
          <option value="2000">2 s</option>
          <option value="5000">5 s</option>
          <option value="10000">10 s</option>
          <option value="30000"${histWindowMs === 30000 ? ' selected' : ''}>30 s</option>
          <option value="60000"${histWindowMs === 60000 ? ' selected' : ''}>1 min</option>
          <option value="300000"${histWindowMs === 300000 ? ' selected' : ''}>5 min</option>
          <option value="600000"${histWindowMs === 600000 ? ' selected' : ''}>10 min</option>
          <option value="1800000"${histWindowMs === 1800000 ? ' selected' : ''}>30 min</option>
          <option value="3600000"${histWindowMs === 3600000 ? ' selected' : ''}>1 hr</option>
          <option value="21600000"${histWindowMs === 21600000 ? ' selected' : ''}>6 hr</option>
          <option value="43200000"${histWindowMs === 43200000 ? ' selected' : ''}>12 hr</option>
          <option value="86400000"${histWindowMs === 86400000 ? ' selected' : ''}>24 hr</option>
          <option value="172800000"${histWindowMs === 172800000 ? ' selected' : ''}>48 hr</option>
        </select>
        </div>
      </div>
      <canvas id="meter-${sid}-history-canvas" class="meter-history-canvas" role="img" aria-label="Power history graph"></canvas>
      <span class="sr-only" id="meter-${sid}-history-sr"></span>
    </div>
    <span id="meter-${sid}-inst" style="display:none"></span>
  </div>

  <dialog class="meter-detail-dialog" id="meter-${sid}-detail">
    <div class="meter-detail-dialog-header">
      <span class="meter-detail-dialog-title">Device Details — ${nameLabel}</span>
      <div class="meter-detail-dialog-header-actions">
        <button id="meter-${sid}-poll-toggle-btn" class="btn btn-small ${isMonitoring ? 'btn-danger' : 'btn-secondary'}" data-meter-action="toggle-poll" ${!isConnected ? 'disabled' : ''}>${isMonitoring ? 'Stop Polling' : 'Start Polling'}</button>
        <button class="btn btn-text btn-small" data-meter-action="close-more-info" title="Close" aria-label="Close details">✕</button>
      </div>
    </div>
    <div class="meter-detail-dialog-body">

    <div id="meter-${sid}-status" class="control-status-banner warning">
      ${isConnected ? 'Connected. Use Refresh All or individual actions to query the device.' : 'Connect to this meter to use the control API.'}
    </div>

    <div class="meter-detail-toolbar">
      <button class="btn btn-primary btn-small" data-meter-action="refresh-all" ${!isConnected ? 'disabled' : ''}>Refresh All</button>
    </div>

    <div class="meter-detail-section">
      <h4 class="meter-detail-heading">Device Name</h4>
      <div class="form-group">
        <div class="input-group">
          <input id="meter-${sid}-name-input" class="form-input" type="text" placeholder="bench_meter_a" maxlength="20" data-meter-name-key="${keyAttr}" style="width:180px;flex:none;" aria-label="Device name">
          <button class="btn btn-secondary btn-small" data-meter-action="load-name" ${!isConnected ? 'disabled' : ''}>Load</button>
          <button class="btn btn-primary btn-small" data-meter-action="save-name" ${!isConnected ? 'disabled' : ''}>Save</button>
        </div>
        <p class="control-helper-text">Letters, numbers, and _ only. Spaces auto-convert to _.</p>
      </div>
    </div>

    <div class="meter-detail-section">
      <h4 class="meter-detail-heading">System Actions</h4>
      <div class="meter-sys-actions">
        <div class="meter-sys-action-row">
          <button class="btn btn-secondary btn-small" data-meter-action="sys-save" ${!isConnected ? 'disabled' : ''}>Save Config</button>
          <span class="control-helper-text">Persist current in-memory configuration to non-volatile storage (sys.save).</span>
        </div>
        <div class="meter-sys-action-row">
          <button class="btn btn-danger btn-small" data-meter-action="sys-rst" ${!isConnected ? 'disabled' : ''}>Reboot</button>
          <span class="control-helper-text">Reboot the meter immediately (sys.rst). The app will auto-reconnect.</span>
        </div>
        <div class="meter-sys-action-row">
          <button class="btn btn-danger btn-small" data-meter-action="sys-dfu" ${!isConnected ? 'disabled' : ''}>Enter DFU Mode</button>
          <span class="control-helper-text">Reboot into firmware update (DFU) mode (sys.dfu). Switch to the Firmware tab to upload.</span>
        </div>
      </div>
      <p id="meter-${sid}-sys-status" class="control-helper-text"></p>
    </div>

    <div class="meter-detail-section">
      <h4 class="meter-detail-heading">Brightness</h4>
      <div class="control-info-grid compact">
        <div class="control-info-item"><span class="control-info-label">Backlight (0-10)</span></div>
        <div class="control-info-item"><div class="input-group"><input id="meter-${sid}-cfg-bright" class="form-input" type="number" min="0" max="10" step="1" placeholder="0-10" style="width:64px;flex:none;" aria-label="Backlight level"><button class="btn btn-secondary btn-small" data-meter-action="cfg-bright" ${!isConnected ? 'disabled' : ''}>Set</button></div></div>
      </div>
      <p id="meter-${sid}-bright-status" class="control-helper-text"></p>
    </div>

    <div class="meter-detail-section">
      <h4 class="meter-detail-heading">Averaging</h4>
      <div class="control-info-grid compact">
        <div class="control-info-item"><span class="control-info-label">Window (0.5-10 s)</span></div>
        <div class="control-info-item"><div class="input-group"><input id="meter-${sid}-cfg-avgw" class="form-input" type="number" min="0.5" max="10" step="0.5" placeholder="0.5-10" style="width:74px;flex:none;" aria-label="Averaging window"><button class="btn btn-secondary btn-small" data-meter-action="cfg-avgw" ${!isConnected ? 'disabled' : ''}>Set</button></div></div>
      </div>
      <p id="meter-${sid}-cfg-status" class="control-helper-text"></p>
    </div>

    <div class="meter-detail-section">
      <h4 class="meter-detail-heading">Identity</h4>
      <div class="control-info-grid compact">
        <div class="control-info-item"><span class="control-info-label">UID</span><span id="meter-${sid}-uid" class="control-info-value control-mono">-</span></div>
        <div class="control-info-item"><span class="control-info-label">Device Name</span><span id="meter-${sid}-dname" class="control-info-value">-</span></div>
        <div class="control-info-item"><span class="control-info-label">Last API Frame</span><span id="meter-${sid}-last-frame" class="control-info-value">No frames yet</span></div>
      </div>
    </div>

    <div class="meter-detail-section">
      <h4 class="meter-detail-heading">USB Debug Console</h4>
      <div class="meter-raw-debug-toolbar">
        <textarea id="meter-${sid}-raw-command" class="control-debug-input" spellcheck="false" placeholder="Paste a raw command here, e.g. proto=2 type=cmd cmd=sys.fw\r\n" aria-label="Raw USB command input"></textarea>
        <div class="meter-raw-debug-actions">
          <button class="btn btn-secondary btn-small" data-meter-action="send-raw" ${!isConnected ? 'disabled' : ''}>Send Raw</button>
          <span class="control-helper-text">Escapes like \r, \n, \t and \\ are decoded before send. RX appears below.</span>
        </div>
      </div>
      <button class="btn btn-text btn-small" data-meter-action="debug-clear" style="margin-bottom:4px">Clear</button>
      <textarea id="meter-${sid}-debug" class="control-debug-console" readonly></textarea>
    </div>

    </div>
  </dialog>
</div>`;
    };

    // ─── SWR / Return Loss card helpers ─────────────────────────────────────

    DWMControl.prototype._getSwrRegistry = function() {
        if (!this.swrCardRegistry) this.swrCardRegistry = new Map();
        return this.swrCardRegistry;
    };

    DWMControl.prototype.swrSafeId = function(id) {
        return String(id).replace(/[^a-zA-Z0-9_-]/g, '_');
    };

    DWMControl.prototype.createSwrCardState = function() {
        return {
            history: [],
            historyWindowMs: 30000,
            lastComputed: null,   // {swr, rl, gamma, fwdW, refW, ts}
            viewMode: 'gauges',
            cardLayout: 'both',
            bestSwr:  null,   // lowest SWR seen (avg metric)
            worstSwr: null,   // highest SWR seen (avg metric)
            bestRl:   null,   // highest RL (dB) seen (avg metric)
            worstRl:  null,   // lowest RL (dB) seen (avg metric)
        };
    };

    DWMControl.prototype.addSwrCard = function() {
        if (!this.config.swrCards) this.config.swrCards = [];
        const id = `swr-${Date.now()}`;
        this.config.swrCards.push({ id, fwdKey: null, refKey: null, fwdMetric: 'avg', refMetric: 'avg' });
      if (!Array.isArray(this.config.boardCardOrder)) this.config.boardCardOrder = [];
      const swrToken = `swr:${id}`;
      if (!this.config.boardCardOrder.includes(swrToken)) this.config.boardCardOrder.push(swrToken);
        this.saveConfig();
        this.refreshMeterBoard();
    };

    // fromSite: the Site no longer has it, so there is nothing to take out of the Site.
    DWMControl.prototype.removeSwrCard = function(id, { fromSite = false } = {}) {
        if (!Array.isArray(this.config.swrCards)) return;
        const gone = this.config.swrCards.find(c => c.id === id);
        if (gone && gone.item && !fromSite) this._siteItemForget?.(gone);
        this.config.swrCards = this.config.swrCards.filter(c => c.id !== id);
      if (Array.isArray(this.config.boardCardOrder)) {
        const token = `swr:${id}`;
        this.config.boardCardOrder = this.config.boardCardOrder.filter(t => t !== token);
      }
        this._getSwrRegistry().delete(id);
        const el = document.getElementById(`swr-card-${this.swrSafeId(id)}`);
        if (el) el.remove();
        this.saveConfig();
    };

    DWMControl.prototype._swrMeterOptions = function(selectedKey, disabledKey) {
        let html = '<option value="">— Select meter —</option>';
        for (const [key, rec] of this.meterRegistry.entries()) {
            // Build a descriptive label: name + short port path
            const name      = rec.friendlyName || 'DWM V2';
            // Where the meter is: its port here, or the Meter Host that has it.
            const portShort = rec.remoteHost
                ? `remote, on ${this._pairedHostName?.(rec.remoteHost) || 'another Meter Host'}`
                : (rec.portPath ? rec.portPath.replace(/^\/dev\//, '') : null);
            const inUse = (key === disabledKey && key !== selectedKey);
            const label = (portShort ? `${name}  ·  ${portShort}` : name) + (inUse ? '  (in use)' : '');
            const sel  = key === selectedKey ? ' selected' : '';
            const dis  = inUse ? ' disabled style="color:var(--text-muted,#888)"' : '';
            html += `<option value="${this.escapeHtml(key)}"${sel}${dis}>${this.escapeHtml(label)}</option>`;
        }
        return html;
    };

    DWMControl.prototype._refreshSwrMeterSelects = function() {
        const swrCards = Array.isArray(this.config.swrCards) ? this.config.swrCards : [];
        for (const cfg of swrCards) {
            const sid = this.swrSafeId(cfg.id);
            const fwdSel = document.getElementById(`swr-${sid}-fwd-key`);
            const refSel = document.getElementById(`swr-${sid}-ref-key`);
            const fwdVal = fwdSel ? fwdSel.value : null;
            const refVal = refSel ? refSel.value : null;
            if (fwdSel) fwdSel.innerHTML = this._swrMeterOptions(fwdVal, refVal);
            if (refSel) refSel.innerHTML = this._swrMeterOptions(refVal, fwdVal);
        }
        for (const cfg of Array.isArray(this.config.gainCards) ? this.config.gainCards : []) this._refreshGainMeterSelects(cfg);
    };

    DWMControl.prototype._swrMetricOptions = function(selected) {
        const opts = [
            { v: 'avg',  l: 'AVG — Average'       },
            { v: 'inst', l: 'INST — Instantaneous' },
            { v: 'peak', l: 'PEP — Peak Envelope'  },
        ];
        return opts.map(o => `<option value="${o.v}"${o.v === selected ? ' selected' : ''}>${o.l}</option>`).join('');
    };

    DWMControl.prototype.renderSwrCard = function(swrRec) {
        const id  = swrRec.id;
        const sid = this.swrSafeId(id);
        const histWindowMs = swrRec.state?.historyWindowMs || 30000;
        const viewMode     = swrRec.state?.viewMode    || 'gauges';
        const cardLayout   = swrRec.state?.cardLayout  || 'both';
        const histRangeOptions = [
            [5000, '5 s'], [10000, '10 s'], [30000, '30 s'], [60000, '1 min'],
            [300000, '5 min'], [600000, '10 min'], [1800000, '30 min'],
            [3600000, '1 hr'], [21600000, '6 hr'], [86400000, '24 hr'],
        ].map(([ms, label]) => `<option value="${ms}"${histWindowMs === ms ? ' selected' : ''}>${label}</option>`).join('');

        return `
<div class="swr-card" data-swr-id="${id}" id="swr-card-${sid}" draggable="true" role="region" aria-label="SWR / Return Loss card">
  <div class="swr-card-header">
    <span class="meter-drag-handle" title="Drag to reorder" aria-hidden="true">&#8942;</span>
    <div class="swr-card-title-area">
      <span class="swr-card-title" role="heading" aria-level="3">SWR / Return Loss</span>
    </div>
    <div class="swr-card-header-right">
      <span class="swr-status-text" id="swr-${sid}-status">Select forward and reflected power sources above.</span>
      <button class="btn btn-text btn-small swr-remove-btn" data-swr-id="${id}" data-swr-action="remove">&#x2715; Remove</button>
    </div>
  </div>

  <div class="swr-source-bar">
    <div class="swr-source-group">
      <label class="swr-source-label" for="swr-${sid}-fwd-key">Forward Power</label>
      <div class="swr-source-selects">
        <select id="swr-${sid}-fwd-key" class="form-select form-select-sm" data-swr-id="${id}" data-swr-field="fwdKey">
          ${this._swrMeterOptions(swrRec.fwdKey, swrRec.refKey)}
        </select>
      </div>
    </div>
    <div class="swr-source-arrow">&#x2192;</div>
    <div class="swr-source-group">
      <label class="swr-source-label" for="swr-${sid}-ref-key">Reflected Power</label>
      <div class="swr-source-selects">
        <select id="swr-${sid}-ref-key" class="form-select form-select-sm" data-swr-id="${id}" data-swr-field="refKey">
          ${this._swrMeterOptions(swrRec.refKey, swrRec.fwdKey)}
        </select>
      </div>
    </div>
  </div>
  <div class="swr-metric-row">
    <label class="swr-source-label" for="swr-${sid}-metric">Power Type</label>
    <select id="swr-${sid}-metric" class="form-select form-select-sm" data-swr-id="${id}" data-swr-field="metric">
      ${this._swrMetricOptions(swrRec.fwdMetric)}
    </select>
    <select class="form-select form-select-sm" data-swr-id="${id}" data-swr-field="view" aria-label="View mode">
      <option value="gauges"${viewMode === 'gauges'  ? ' selected' : ''}>Meters</option>
      <option value="history"${viewMode === 'history' ? ' selected' : ''}>History</option>
    </select>
    <select class="form-select form-select-sm" data-swr-id="${id}" data-swr-field="cardLayout" aria-label="Card layout">
      <option value="both"${cardLayout === 'both'     ? ' selected' : ''}>Both Gauges</option>
      <option value="swr-only"${cardLayout === 'swr-only' ? ' selected' : ''}>SWR Only</option>
      <option value="rl-only"${cardLayout === 'rl-only'  ? ' selected' : ''}>Return Loss Only</option>
      <option value="stacked"${cardLayout === 'stacked'  ? ' selected' : ''}>Stacked</option>
    </select>
  </div>

  <div class="swr-gauges-view" id="swr-${sid}-gauges-view" data-layout="${cardLayout}"${viewMode === 'history' ? ' style="display:none"' : ''}>
    <div class="swr-gauge-pair">
      <div class="swr-gauge-panel" data-swr-panel="swr">
        <div class="swr-gauge-panel-label">SWR</div>
        <canvas id="swr-${sid}-gauge-swr" class="meter-gauge-radial-canvas" role="img" aria-label="SWR gauge"></canvas>
      </div>
      <div class="swr-gauge-panel" data-swr-panel="rl">
        <div class="swr-gauge-panel-label">Return Loss</div>
        <canvas id="swr-${sid}-gauge-rl" class="meter-gauge-radial-canvas" role="img" aria-label="Return loss gauge"></canvas>
      </div>
    </div>
    <div class="swr-derived-chips">
      <div class="swr-chip swr-chip-swr">
        <span class="swr-chip-label">SWR</span>
        <span id="swr-${sid}-val-swr" class="swr-chip-value">—</span>
      </div>
      <div class="swr-chip swr-chip-rl">
        <span class="swr-chip-label">Return Loss</span>
        <span id="swr-${sid}-val-rl" class="swr-chip-value">—</span>
      </div>
      <div class="swr-chip swr-chip-gamma">
        <span class="swr-chip-label">&#x393; Refl. Coeff.</span>
        <span id="swr-${sid}-val-gamma" class="swr-chip-value">—</span>
      </div>
      <div class="swr-chip swr-chip-fwd">
        <span class="swr-chip-label">Forward</span>
        <span id="swr-${sid}-val-fwd" class="swr-chip-value">—</span>
      </div>
      <div class="swr-chip swr-chip-ref">
        <span class="swr-chip-label">Reflected</span>
        <span id="swr-${sid}-val-ref" class="swr-chip-value">—</span>
      </div>
      <div class="swr-chip swr-chip-best">
        <span class="swr-chip-label">BEST SWR</span>
        <span id="swr-${sid}-val-best-swr" class="swr-chip-value swr-chip-best-val">—</span>
      </div>
      <div class="swr-chip swr-chip-best-rl">
        <span class="swr-chip-label">BEST RL</span>
        <span id="swr-${sid}-val-best-rl" class="swr-chip-value swr-chip-best-val">—</span>
      </div>
      <div class="swr-chip swr-chip-worst">
        <span class="swr-chip-label">WORST SWR</span>
        <span id="swr-${sid}-val-worst-swr" class="swr-chip-value swr-chip-worst-val">—</span>
      </div>
      <div class="swr-chip swr-chip-worst-rl">
        <span class="swr-chip-label">WORST RL</span>
        <span id="swr-${sid}-val-worst-rl" class="swr-chip-value swr-chip-worst-val">—</span>
      </div>
      <button class="btn btn-danger btn-small swr-bw-reset-btn" data-swr-id="${id}" data-swr-action="reset-best-worst" title="Reset BEST / WORST to current reading">STAT Reset</button>
    </div>
  </div>

  <div class="swr-history-view" id="swr-${sid}-history-view" style="display:none">
    <div class="swr-history-toolbar">
      <span class="meter-range-label">Time</span>
      <select class="meter-history-range-select" id="swr-${sid}-history-range" data-swr-id="${id}" data-swr-field="historyRange" aria-label="History time window">
        ${histRangeOptions}
      </select>
    </div>
    <canvas id="swr-${sid}-history-canvas" class="meter-history-canvas" role="img" aria-label="SWR history graph"></canvas>
  </div>
</div>`;
    };

    // ─── Gain card helpers ───────────────────────────────────────────────────

    // What a Gain card knows beyond its settings. The settings themselves (meters, metric,
    // view, history range) are read from config.gainCards, the only place they are kept.
    DWMControl.prototype._getGainRegistry = function() {
        if (!this.gainCardRegistry) this.gainCardRegistry = new Map();
        return this.gainCardRegistry;
    };

    DWMControl.prototype.createGainCardState = function() {
        return {
            history: [],        // {t, gain}
            historyOf: null,    // the meters and metric the history was made from
            lastComputed: null, // {gainDb, ratio, inW, outW, ts}
        };
    };

    DWMControl.prototype._gainCardState = function(cfg) {
        const registry = this._getGainRegistry();
        if (!registry.has(cfg.id)) registry.set(cfg.id, { id: cfg.id, state: this.createGainCardState() });
        return registry.get(cfg.id).state;
    };

    DWMControl.prototype.addGainCard = function() {
        if (!Array.isArray(this.config.gainCards)) this.config.gainCards = [];
        const id = `gain-${Date.now()}`;
        this.config.gainCards.push({ id, inKey: null, outKey: null, metric: 'avg', viewMode: 'readout', historyWindowMs: 30000 });
        if (!Array.isArray(this.config.boardCardOrder)) this.config.boardCardOrder = [];
        const token = `gain:${id}`;
        if (!this.config.boardCardOrder.includes(token)) this.config.boardCardOrder.push(token);
        this.saveConfig();
        this.refreshMeterBoard();
    };

    // fromSite: the Site no longer has it, so there is nothing to take out of the Site.
    DWMControl.prototype.removeGainCard = function(id, { fromSite = false } = {}) {
        if (!Array.isArray(this.config.gainCards)) return;
        const gone = this.config.gainCards.find(c => c.id === id);
        if (gone && gone.item && !fromSite) this._siteItemForget?.(gone);
        this.config.gainCards = this.config.gainCards.filter(c => c.id !== id);
        if (Array.isArray(this.config.boardCardOrder)) {
            const token = `gain:${id}`;
            this.config.boardCardOrder = this.config.boardCardOrder.filter(t => t !== token);
        }
        this._getGainRegistry().delete(id);
        const el = document.getElementById(`gain-card-${this.swrSafeId(id)}`);
        if (el) el.remove();
        this.saveConfig();
    };

    // Draws the meter choices again when they changed. Left alone otherwise: writing them
    // closes a list the user has open.
    DWMControl.prototype._refreshGainMeterSelects = function(cfg) {
        const sid = this.swrSafeId(cfg.id);
        const fill = (el, selected, other) => {
            if (!el) return;
            const html = this._swrMeterOptions(selected, other);
            if (el.dataset.drawn === html) return;
            el.innerHTML = html;
            el.dataset.drawn = html;
        };
        fill(document.getElementById(`gain-${sid}-in-key`), cfg.inKey, cfg.outKey);
        fill(document.getElementById(`gain-${sid}-out-key`), cfg.outKey, cfg.inKey);
    };

    DWMControl.prototype.renderGainCard = function(cfg) {
        const id  = this.escapeHtml(cfg.id);
        const sid = this.swrSafeId(cfg.id);
        const isHistory = cfg.viewMode === 'history';
        const windowMs  = cfg.historyWindowMs || 30000;
        const histRangeOptions = [
            [5000, '5 s'], [10000, '10 s'], [30000, '30 s'], [60000, '1 min'],
            [300000, '5 min'], [600000, '10 min'], [1800000, '30 min'],
            [3600000, '1 hr'], [21600000, '6 hr'], [86400000, '24 hr'],
        ].map(([ms, label]) => `<option value="${ms}"${windowMs === ms ? ' selected' : ''}>${label}</option>`).join('');

        return `
<div class="gain-card" data-gain-id="${id}" id="gain-card-${sid}" draggable="true" role="region" aria-label="Gain card">
  <div class="swr-card-header">
    <span class="meter-drag-handle" title="Drag to reorder" aria-hidden="true">&#8942;</span>
    <div class="swr-card-title-area">
      <span class="swr-card-title" role="heading" aria-level="3">Gain</span>
    </div>
    <div class="swr-card-header-right">
      <span class="swr-status-text" id="gain-${sid}-status"></span>
      <button class="btn btn-text btn-small swr-remove-btn" data-gain-id="${id}" data-gain-action="remove" aria-label="Remove Gain card">&#x2715; Remove</button>
    </div>
  </div>

  <div class="swr-source-bar">
    <div class="swr-source-group">
      <label class="swr-source-label" for="gain-${sid}-in-key">Input Meter</label>
      <div class="swr-source-selects">
        <select id="gain-${sid}-in-key" class="form-select form-select-sm" data-gain-id="${id}" data-gain-field="inKey">
          ${this._swrMeterOptions(cfg.inKey, cfg.outKey)}
        </select>
      </div>
    </div>
    <div class="swr-source-arrow" aria-hidden="true">&#x2192;</div>
    <div class="swr-source-group">
      <label class="swr-source-label" for="gain-${sid}-out-key">Output Meter</label>
      <div class="swr-source-selects">
        <select id="gain-${sid}-out-key" class="form-select form-select-sm" data-gain-id="${id}" data-gain-field="outKey">
          ${this._swrMeterOptions(cfg.outKey, cfg.inKey)}
        </select>
      </div>
    </div>
  </div>
  <div class="swr-metric-row">
    <label class="swr-source-label" for="gain-${sid}-metric">Power Type</label>
    <select id="gain-${sid}-metric" class="form-select form-select-sm" data-gain-id="${id}" data-gain-field="metric">
      ${this._swrMetricOptions(cfg.metric || 'avg')}
    </select>
    <select class="form-select form-select-sm" data-gain-id="${id}" data-gain-field="view" aria-label="View mode">
      <option value="readout"${isHistory ? '' : ' selected'}>Readout</option>
      <option value="history"${isHistory ? ' selected' : ''}>History</option>
    </select>
  </div>
  <div class="gain-message" id="gain-${sid}-message">IN &amp; OUT Not Set</div>

  <div class="gain-readout-view" id="gain-${sid}-readout-view" role="group" aria-label="Gain readout"${isHistory ? ' style="display:none"' : ''}>
    <div class="gain-main">
      <span class="swr-chip-label">Gain</span>
      <span id="gain-${sid}-val-gain" class="gain-main-value">—</span>
    </div>
    <div class="swr-derived-chips">
      <div class="swr-chip">
        <span class="swr-chip-label">Power Ratio</span>
        <span id="gain-${sid}-val-ratio" class="swr-chip-value">—</span>
      </div>
      <div class="swr-chip">
        <span class="swr-chip-label">Input</span>
        <span id="gain-${sid}-val-in" class="swr-chip-value">—</span>
      </div>
      <div class="swr-chip">
        <span class="swr-chip-label">Output</span>
        <span id="gain-${sid}-val-out" class="swr-chip-value">—</span>
      </div>
    </div>
  </div>

  <div class="swr-history-view" id="gain-${sid}-history-view"${isHistory ? '' : ' style="display:none"'}>
    <div class="swr-history-toolbar">
      <span class="meter-range-label">Time</span>
      <select class="meter-history-range-select" id="gain-${sid}-history-range" data-gain-id="${id}" data-gain-field="historyRange" aria-label="History time window">
        ${histRangeOptions}
      </select>
    </div>
    <canvas id="gain-${sid}-history-canvas" class="meter-history-canvas" role="img" aria-label="Gain history graph"></canvas>
  </div>
</div>`;
    };

    // ─── Canvas resize / zoom repaint ─────────────────────────────────────────

    // ─── Auto-fit ────────────────────────────────────────────────────────────
    // How many columns show the cards largest. `groups` is the number of cards under each
    // heading (each group starts a new row), `width` and `height` the room for cards and
    // headings together, `headings` the height the headings take. A card is as tall as
    // its gauges, which are as wide as half the card, so more columns make shorter cards:
    // the answer is the column count whose gauges come out largest while every card still
    // fits without scrolling. When nothing fits, the most columns that keep a gauge
    // readable, so that the most cards are in view.
    const FIT = { gap: 16, chrome: 118, inset: 44, ratio: 324 / 420, minGauge: 200, minCard: 300 };

    DWMControl.prototype._boardFitPlan = function({ width, height, groups, headings }) {
        const counts = (Array.isArray(groups) ? groups : []).map(n => Math.floor(Number(n) || 0)).filter(n => n > 0);
        if (!counts.length || !(width > 0) || !(height > 0)) return { columns: 1, gaugeW: 0, fits: false };
        const most = Math.max(...counts);
        let best = null;
        let widest = null;
        for (let columns = 1; columns <= most; columns += 1) {
            const cardW = (width - FIT.gap * (columns - 1)) / columns;
            if (columns > 1 && cardW < FIT.minCard) break;
            const rows = counts.reduce((sum, n) => sum + Math.ceil(n / columns), 0);
            const perCard = (height - (Number(headings) || 0) - FIT.gap * (rows - 1)) / rows;
            const byWidth = (cardW - FIT.inset) / 2;
            const byHeight = (perCard - FIT.chrome) / FIT.ratio;
            const plan = { columns, gaugeW: Math.round(Math.min(byWidth, byHeight)), fits: byHeight >= FIT.minGauge && byWidth >= FIT.minGauge / 2 };
            if (plan.fits && (!best || plan.gaugeW > best.gaugeW)) best = plan;
            if (byWidth >= FIT.minGauge) widest = { columns, gaugeW: Math.round(byWidth), fits: false };
            else if (!widest) widest = { columns, gaugeW: Math.round(byWidth), fits: false };
        }
        return best || widest;
    };

    // Applies the plan to the board when its layout is Auto-Fit; any other layout keeps
    // the columns its name says. Answers true when the columns changed.
    DWMControl.prototype._fitBoard = function() {
        const board = document.getElementById('meter-board');
        if (!board) return false;
        const before = board.style.gridTemplateColumns || '';
        if (board.dataset.boardLayout !== 'auto-fit') {
            this._boardFit = null;
            board.style.gridTemplateColumns = '';
            return before !== '';
        }
        const main = document.querySelector('.meter-page-main');
        const groups = [];
        let headings = 0;
        let cards = 0;
        for (const child of Array.from(board.children || [])) {
            if (child.classList?.contains('board-section')) {
                headings += (child.offsetHeight || 0) + FIT.gap;
                if (child.classList.contains('board-section-host') || cards > 0) { groups.push(cards); cards = 0; }
            } else if (!child.hidden && ['meter-card', 'swr-card', 'gain-card'].some(name => child.classList?.contains(name))) {
                cards += 1;
            }
        }
        groups.push(cards);
        const style = typeof getComputedStyle === 'function' ? getComputedStyle(board) : null;
        const padX = style ? (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0) : 32;
        const padY = style ? (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0) : 32;
        const above = main && typeof board.getBoundingClientRect === 'function' && typeof main.getBoundingClientRect === 'function'
            ? Math.max(0, board.getBoundingClientRect().top - main.getBoundingClientRect().top + (main.scrollTop || 0)) : 0;
        const plan = this._boardFitPlan({
            width: (board.clientWidth || 0) - padX,
            height: (main ? main.clientHeight : 0) - above - padY,
            groups,
            headings,
        });
        this._boardFit = plan;
        const columns = `repeat(${plan.columns}, minmax(0, 1fr))`;
        board.style.gridTemplateColumns = columns;
        return before !== columns;
    };

    DWMControl.prototype._repaintAllCanvases = function() {
      this._gaugeCapW = 0; // the window or the columns may have changed (_gaugeFitWidth)
      this._fitBoard();
      document.querySelectorAll('canvas.meter-gauge-radial-canvas, canvas.meter-history-canvas').forEach(canvas => {
        delete canvas.dataset.cssWidth;
        delete canvas.dataset.cssHeight;
      });

        // Repaint all power meter gauge + history canvases
        for (const [key, record] of this.meterRegistry.entries()) {
            if (record.state?.lastSnapshotResponse) {
                requestAnimationFrame(() => this._updateMeterGauges(key, record.state.lastSnapshotResponse));
            }
            this._drawMeterHistory(key);
        }
        // Repaint all SWR gauge + history canvases
        if (this.swrCardRegistry) {
            for (const [id, rec] of this.swrCardRegistry.entries()) {
                if (rec.fwdKey) {
                    requestAnimationFrame(() => this._updateSwrCardsForMeter(rec.fwdKey));
                }
                this._drawSwrHistory(id);
            }
        }
        for (const cfg of this.config.gainCards || []) this._drawGainHistory(cfg.id);
    };

    DWMControl.prototype._setupCanvasResizeObserver = function() {
        const main = document.querySelector('.meter-page-main');
        if (!main || this._canvasResizeObserver) return;

        let debounceTimer = null;
        const repaint = () => {
            clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => this._repaintAllCanvases(), 80);
        };

        this._canvasResizeObserver = new ResizeObserver(repaint);
        this._canvasResizeObserver.observe(main);

        // A card or a heading came or went: Auto-Fit may want other columns.
        const board = document.getElementById('meter-board');
        if (board && typeof MutationObserver === 'function') {
            this._boardFitObserver = new MutationObserver(() => { if (this._fitBoard()) repaint(); });
            this._boardFitObserver.observe(board, { childList: true });
        }

        // Also repaint when device pixel ratio changes (Electron Ctrl+/- zoom)
        const trackDprChange = () => {
            const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
            mq.addEventListener('change', () => { repaint(); trackDprChange(); }, { once: true });
        };
        trackDprChange();
    };

})();
