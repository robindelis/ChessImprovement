// Repertoire Studio — Resilient Backend Transport, Auto-Reconnect & Native Bridge
// Wraps relative /api/* fetch & EventSource calls for hosted (asusrobin) + Capacitor Android,
// and drives the subtle telemetry connection indicator in the studio chrome.
(function (global) {
    'use strict';

    const DEFAULT_HOSTED_URL = 'http://100.71.130.121:38281';
    const STORAGE_KEY_URL = 'chess_backend_url';
    const HEALTH_TIMEOUT_MS = 4000;
    const POLL_CONNECTED_MS = 12000;
    const RETRY_DELAYS_MS = [1800, 2500, 4000, 6500, 10000];

    function isNativeCapacitor() {
        try {
            const cap = global.Capacitor;
            if (cap && typeof cap.isNativePlatform === 'function') {
                return Boolean(cap.isNativePlatform());
            }
            const proto = global.location && global.location.protocol;
            if (proto === 'capacitor:' || proto === 'ionic:') return true;
            // Capacitor Android uses https://localhost or http://localhost (port 80/443, not 38281)
            const host = global.location && global.location.hostname;
            const port = global.location && global.location.port;
            if (cap && host === 'localhost' && port !== '38281') return true;
        } catch (_) {}
        return false;
    }

    function isTestHarnessEnv() {
        try {
            if (typeof global.window === 'undefined') return true;
            const loc = global.location;
            if (!loc || !loc.protocol || loc.protocol === 'about:') return true;
            if (typeof global.fetch !== 'function') return true;
        } catch (_) {
            return true;
        }
        return false;
    }

    function normalizeBaseUrl(raw) {
        if (!raw || typeof raw !== 'string') return '';
        let url = raw.trim();
        if (!url) return '';
        if (!/^https?:\/\//i.test(url)) {
            url = 'http://' + url;
        }
        return url.replace(/\/+$/, '');
    }

    function getConfiguredBaseUrl() {
        let saved = '';
        try {
            if (typeof global.localStorage !== 'undefined') {
                saved = normalizeBaseUrl(global.localStorage.getItem(STORAGE_KEY_URL) || '');
            }
        } catch (_) {}
        if (saved) return saved;
        if (isNativeCapacitor()) return DEFAULT_HOSTED_URL;
        // Webapp served directly by FastAPI (either on asusrobin:38281 or localhost:38281): same-origin
        return '';
    }

    function resolveApiUrl(inputUrl, baseOverride) {
        if (typeof inputUrl !== 'string') return inputUrl;
        if (!inputUrl.startsWith('/api/')) return inputUrl;
        const base = baseOverride !== undefined ? baseOverride : getConfiguredBaseUrl();
        return base ? base + inputUrl : inputUrl;
    }

    function formatUptime(sec) {
        if (typeof sec !== 'number' || Number.isNaN(sec) || sec < 0) return '';
        const h = Math.floor(sec / 3600);
        const m = Math.floor((sec % 3600) / 60);
        if (h >= 24) {
            const d = Math.floor(h / 24);
            return `${d}d ${h % 24}h`;
        }
        if (h > 0) return `${h}h ${m}m`;
        if (m > 0) return `${m}m`;
        return `${sec}s`;
    }

    function deriveShortHostLabel(baseUrl, reportedHost) {
        if (reportedHost && typeof reportedHost === 'string') {
            const cleaned = reportedHost.trim();
            if (cleaned) return cleaned.toLowerCase();
        }
        const target = baseUrl || (global.location && global.location.hostname) || 'local';
        try {
            const parsed = new URL(target.startsWith('http') ? target : 'http://' + target);
            if (parsed.hostname === '100.71.130.121') return 'asusrobin';
            if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') return 'local';
            return parsed.hostname;
        } catch (_) {
            return 'server';
        }
    }

    class BackendConnectionManager {
        constructor() {
            this.baseUrl = getConfiguredBaseUrl();
            this.state = 'connecting'; // 'connecting' | 'online' | 'reconnecting' | 'offline'
            this.failures = 0;
            this.latencyMs = null;
            this.serverHost = '';
            this.engineReady = true;
            this.uptimeSeconds = null;
            this.lastSeenEpoch = null;
            this.lastBootSignature = null;
            this._timer = null;
            this._inFlight = null;
            this._nativeFetch = typeof global.fetch === 'function' ? global.fetch.bind(global) : null;
            this._nativeEventSource = typeof global.EventSource === 'function' ? global.EventSource : null;
            this._wasDegraded = false;

            if (!isTestHarnessEnv()) {
                this._installTransports();
                this._bindLifecycle();
            }
        }

        getBaseUrl() {
            return this.baseUrl;
        }

        getDisplayUrl() {
            if (this.baseUrl) return this.baseUrl;
            try {
                if (global.location && global.location.origin && global.location.origin !== 'null') {
                    return global.location.origin;
                }
            } catch (_) {}
            return DEFAULT_HOSTED_URL;
        }

        setBaseUrl(rawUrl) {
            const normalized = normalizeBaseUrl(rawUrl);
            this.baseUrl = normalized || (isNativeCapacitor() ? DEFAULT_HOSTED_URL : '');
            try {
                if (typeof global.localStorage !== 'undefined') {
                    if (normalized) {
                        global.localStorage.setItem(STORAGE_KEY_URL, normalized);
                    } else {
                        global.localStorage.removeItem(STORAGE_KEY_URL);
                    }
                }
            } catch (_) {}
            this.failures = 0;
            this.lastBootSignature = null;
            this.setState('connecting');
            return this.checkHealth(true);
        }

        _installTransports() {
            const self = this;

            if (this._nativeFetch) {
                global.fetch = function (resource, init) {
                    let nextResource = resource;
                    let isApiCall = false;
                    let isHealthCall = false;

                    if (typeof resource === 'string') {
                        isApiCall = resource.startsWith('/api/');
                        isHealthCall = resource.startsWith('/api/health');
                        if (isApiCall) {
                            nextResource = resolveApiUrl(resource, self.baseUrl);
                        }
                    } else if (resource && typeof resource === 'object' && typeof resource.url === 'string') {
                        const rawUrl = resource.url;
                        if (rawUrl.startsWith('/api/')) {
                            isApiCall = true;
                            isHealthCall = rawUrl.startsWith('/api/health');
                            nextResource = new Request(resolveApiUrl(rawUrl, self.baseUrl), resource);
                        }
                    }

                    const promise = self._nativeFetch(nextResource, init);
                    if (!isApiCall || isHealthCall) return promise;

                    return promise.then(
                        (res) => {
                            if (res && res.status >= 502 && res.status <= 504) {
                                self._noteTransportFailure();
                            } else if (res && res.status > 0 && self.state !== 'online') {
                                self.checkHealth(true);
                            }
                            return res;
                        },
                        (err) => {
                            if (!err || err.name !== 'AbortError') {
                                self._noteTransportFailure();
                            }
                            throw err;
                        }
                    );
                };
            }

            if (this._nativeEventSource) {
                const NativeES = this._nativeEventSource;
                global.EventSource = function (url, config) {
                    const resolved = resolveApiUrl(String(url || ''), self.baseUrl);
                    return new NativeES(resolved, config);
                };
                global.EventSource.prototype = NativeES.prototype;
                global.EventSource.CONNECTING = NativeES.CONNECTING;
                global.EventSource.OPEN = NativeES.OPEN;
                global.EventSource.CLOSED = NativeES.CLOSED;
            }
        }

        _bindLifecycle() {
            if (typeof global.addEventListener === 'function') {
                global.addEventListener('online', () => this.checkHealth(true));
                global.addEventListener('offline', () => {
                    this.failures = Math.max(this.failures, 3);
                    this._wasDegraded = true;
                    this.setState('offline');
                });
                global.addEventListener('focus', () => {
                    if (this.state !== 'online') this.checkHealth(true);
                });
            }
            if (typeof global.document !== 'undefined' && typeof global.document.addEventListener === 'function') {
                global.document.addEventListener('visibilitychange', () => {
                    if (!global.document.hidden) {
                        this.checkHealth(true);
                    }
                });
            }
        }

        _noteTransportFailure() {
            if (this.state === 'online') {
                this.failures = 1;
                this._wasDegraded = true;
                this.setState('reconnecting');
                this._scheduleNext(900);
            }
        }

        start() {
            if (isTestHarnessEnv()) return;
            this._wireStatusUI();
            this.checkHealth(true);
        }

        _wireStatusUI() {
            const bind = () => {
                const pill = global.document && global.document.getElementById('backendStatusPill');
                if (pill && !pill._connBound) {
                    pill._connBound = true;
                    pill.addEventListener('click', () => {
                        if (this.state === 'offline' || this.state === 'reconnecting') {
                            this.setState('connecting');
                            this.checkHealth(true);
                        } else if (global.app && typeof global.app.openSettingsModal === 'function') {
                            global.app.openSettingsModal();
                        }
                    });
                }
                this.renderStatusUI();
            };

            if (typeof global.document === 'undefined') return;
            if (global.document.readyState === 'loading') {
                global.document.addEventListener('DOMContentLoaded', bind);
            } else {
                bind();
            }
        }

        setState(nextState) {
            const changed = this.state !== nextState;
            this.state = nextState;
            this.renderStatusUI();
            if (changed && typeof global.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
                global.dispatchEvent(new CustomEvent('chess:backend-status', {
                    detail: {
                        state: this.state,
                        host: this.serverHost,
                        latencyMs: this.latencyMs,
                        engineReady: this.engineReady,
                        baseUrl: this.baseUrl
                    }
                }));
            }
        }

        renderStatusUI() {
            if (typeof global.document === 'undefined') return;
            const pill = global.document.getElementById('backendStatusPill');
            const label = global.document.getElementById('backendStatusLabel');
            const detail = global.document.getElementById('settingsServerStatus');
            const hostShort = deriveShortHostLabel(this.baseUrl, this.serverHost);

            if (pill) {
                pill.dataset.state = this.state;
                pill.classList.remove('is-online', 'is-reconnecting', 'is-offline', 'is-connecting');
                pill.classList.add(`is-${this.state}`);

                const parts = [];
                if (this.state === 'online') {
                    parts.push(`Connected to ${hostShort}`);
                    if (this.latencyMs !== null) parts.push(`${this.latencyMs} ms`);
                    if (this.engineReady) parts.push('Stockfish 19 ready');
                    const up = formatUptime(this.uptimeSeconds);
                    if (up) parts.push(`up ${up}`);
                } else if (this.state === 'reconnecting') {
                    parts.push(`Reconnecting to ${hostShort} (server may be restarting)… Click to retry.`);
                } else if (this.state === 'offline') {
                    parts.push(`Backend unreachable (${this.getDisplayUrl()}). Click to retry.`);
                } else {
                    parts.push(`Connecting to ${hostShort}…`);
                }
                pill.title = parts.join(' · ');
                pill.setAttribute('aria-label', parts.join(' · '));
            }

            if (label) {
                if (this.state === 'online') {
                    label.textContent = hostShort;
                } else if (this.state === 'reconnecting') {
                    label.textContent = 'Reconnecting…';
                } else if (this.state === 'offline') {
                    label.textContent = 'Offline';
                } else {
                    label.textContent = 'Syncing…';
                }
            }

            if (detail) {
                if (this.state === 'online') {
                    const ms = this.latencyMs !== null ? ` · ${this.latencyMs}ms` : '';
                    detail.textContent = `Connected (${hostShort}${ms})`;
                    detail.className = 'muted-tag text-emerald';
                } else if (this.state === 'reconnecting') {
                    detail.textContent = 'Reconnecting…';
                    detail.className = 'muted-tag text-amber';
                } else if (this.state === 'offline') {
                    detail.textContent = 'Unreachable';
                    detail.className = 'muted-tag text-crimson';
                } else {
                    detail.textContent = 'Checking…';
                    detail.className = 'muted-tag';
                }
            }
        }

        _scheduleNext(overrideMs) {
            if (this._timer) {
                clearTimeout(this._timer);
                this._timer = null;
            }
            if (isTestHarnessEnv()) return;
            let delay = overrideMs;
            if (delay === undefined) {
                if (this.state === 'online') {
                    delay = POLL_CONNECTED_MS;
                } else {
                    const idx = Math.min(Math.max(0, this.failures - 1), RETRY_DELAYS_MS.length - 1);
                    delay = RETRY_DELAYS_MS[idx];
                }
            }
            this._timer = setTimeout(() => {
                if (typeof global.document !== 'undefined' && global.document.hidden && this.state === 'online') {
                    this._scheduleNext(POLL_CONNECTED_MS);
                    return;
                }
                this.checkHealth(false);
            }, delay);
        }

        async checkHealth(force) {
            if (isTestHarnessEnv() || !this._nativeFetch) return false;
            if (this._inFlight && !force) return this._inFlight;

            const run = (async () => {
                const url = resolveApiUrl('/api/health', this.baseUrl);
                const startedAt = Date.now();
                let controller = null;
                let timeoutId = null;

                try {
                    if (typeof AbortController !== 'undefined') {
                        controller = new AbortController();
                        timeoutId = setTimeout(() => {
                            try { controller.abort(); } catch (_) {}
                        }, HEALTH_TIMEOUT_MS);
                    }
                    const res = await this._nativeFetch(url, {
                        method: 'GET',
                        cache: 'no-store',
                        signal: controller ? controller.signal : undefined
                    });
                    if (!res || !res.ok) {
                        throw new Error(`HTTP ${res ? res.status : 'error'}`);
                    }
                    const data = await res.json();
                    const latency = Math.max(1, Date.now() - startedAt);
                    const wasDegraded = this._wasDegraded;

                    // Detect clean backend restart via uptime drop
                    const prevUptime = this.uptimeSeconds;
                    const nextUptime = typeof data.uptime_seconds === 'number' ? data.uptime_seconds : null;
                    const restarted = (
                        prevUptime !== null &&
                        nextUptime !== null &&
                        nextUptime + 5 < prevUptime
                    );

                    this.failures = 0;
                    this._wasDegraded = false;
                    this.latencyMs = latency;
                    this.serverHost = data.host || this.serverHost;
                    this.engineReady = data.engine_ready !== false;
                    this.uptimeSeconds = nextUptime;
                    this.lastSeenEpoch = Date.now();

                    this.setState('online');

                    if (wasDegraded || restarted) {
                        if (typeof global.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
                            global.dispatchEvent(new CustomEvent('chess:backend-reconnected', {
                                detail: {
                                    host: deriveShortHostLabel(this.baseUrl, this.serverHost),
                                    restarted,
                                    latencyMs: latency
                                }
                            }));
                        }
                    }

                    this._scheduleNext();
                    return true;
                } catch (_) {
                    this.failures += 1;
                    this._wasDegraded = true;
                    const nextState = this.failures >= 3 ? 'offline' : 'reconnecting';
                    this.setState(nextState);
                    this._scheduleNext();
                    return false;
                } finally {
                    if (timeoutId) clearTimeout(timeoutId);
                    this._inFlight = null;
                }
            })();

            this._inFlight = run;
            return run;
        }
    }

    const manager = new BackendConnectionManager();
    global.backendConnection = manager;
    global.CHESS_DEFAULT_HOSTED_URL = DEFAULT_HOSTED_URL;
    global.isNativeCapacitorApp = isNativeCapacitor;

    // Configure Capacitor native chrome & Android hardware back button when running as APK
    function initCapacitorNativeBridge() {
        if (!isNativeCapacitor()) return;
        try {
            const plugins = global.Capacitor && global.Capacitor.Plugins;
            if (plugins && plugins.StatusBar) {
                plugins.StatusBar.setBackgroundColor({ color: '#0E1116' }).catch(() => {});
                plugins.StatusBar.setStyle({ style: 'DARK' }).catch(() => {});
            }
            if (plugins && plugins.SplashScreen) {
                setTimeout(() => {
                    plugins.SplashScreen.hide().catch(() => {});
                }, 250);
            }
            if (plugins && plugins.App && typeof plugins.App.addListener === 'function') {
                plugins.App.addListener('backButton', ({ canGoBack }) => {
                    const openDialog = global.document && global.document.querySelector('dialog[open]');
                    if (openDialog && typeof openDialog.close === 'function') {
                        openDialog.close();
                        return;
                    }
                    const openSheet = global.document && global.document.querySelector('.mobile-filters-open');
                    if (openSheet) {
                        openSheet.classList.remove('mobile-filters-open');
                        return;
                    }
                    if (global.app && global.app.currentTab !== 'repertoire' && !global.app.fairPlayLocked) {
                        global.app.showTab('repertoire');
                        return;
                    }
                    if (typeof plugins.App.minimizeApp === 'function') {
                        plugins.App.minimizeApp();
                    } else if (!canGoBack && typeof plugins.App.exitApp === 'function') {
                        plugins.App.exitApp();
                    }
                });
            }
            if (typeof global.document !== 'undefined' && global.document.documentElement) {
                global.document.documentElement.classList.add('is-capacitor-android');
            }
        } catch (_) {}
    }

    if (!isTestHarnessEnv()) {
        manager.start();
        if (typeof global.document !== 'undefined') {
            if (global.document.readyState === 'loading') {
                global.document.addEventListener('DOMContentLoaded', initCapacitorNativeBridge);
            } else {
                initCapacitorNativeBridge();
            }
        }
    }
})(typeof window !== 'undefined' ? window : globalThis);
