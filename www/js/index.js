// --- 1. buat nyimpen tiap status yang ada di apk
let db = null;
let auth = null;
let currentUser = null;
let isFirebaseReady = false;
let firebaseStarting = false;
let timerInterval = null; //ini buat hentiin timernya
let timerSeconds = 0;
let currentDetailId = null;
let lastActiveView = 'home';
let currentEditHistoryId = null;
let pendingDeleteAction = null;

// ini kan buat nyimpen di perangkat hp
function saveLocalData(key, data) {
    localStorage.setItem(key, JSON.stringify(data));
}

function genId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function escapeHtml(text) {
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

//nambahin notifikasi
function showToast(message, type = 'info') {
    const container = document.getElementById('toast-container');
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.textContent = message;

    container.appendChild(toast);

    setTimeout(() => {
        toast.classList.add('show');
    }, 10);

    setTimeout(() => {
        toast.classList.remove('show');
        setTimeout(() => {
            toast.remove();
        }, 300);
    }, 3000);
}

// --- 3. PENYIMPANAN LOKAL + SINKRONISASI (SyncedStore) ---
class SyncedStore {
    constructor(name, storageKey, normalize, onChange) {
        this.name = name;
        this.key = storageKey;
        this.normalize = normalize;
        this.onChange = onChange || function() {};
        this.items = new Map();
        this.pending = new Set();
        this.col = null;
        this.unsub = null;
        this.firstSyncDone = false;
        this._load();
    }

    _load() {
        let raw = [];
        let pend = [];
        try { raw = JSON.parse(localStorage.getItem(this.key) || '[]'); } catch (e) { raw = []; }
        try { pend = JSON.parse(localStorage.getItem(this.key + '_pending') || '[]'); } catch (e) { pend = []; }
        this.items = new Map();
        raw.forEach(entry => {
            const item = this.normalize(entry);
            if (item) this.items.set(item.id, item);
        });
        this.pending = new Set(pend);
        this._persist();
    }

    _persist() { saveLocalData(this.key, [...this.items.values()]); }
    _persistPending() { saveLocalData(this.key + '_pending', [...this.pending]); }

    list() { return [...this.items.values()]; }
    has(id) { return this.items.has(id); }
    get(id) { return this.items.get(id); }

    put(item) {
        item.updatedAt = Date.now();
        this.items.set(item.id, item);
        if (this.pending.delete(item.id)) this._persistPending();
        this._persist();
        if (this.col) {
            this.col.doc(item.id).set(item).catch(e => console.error('Gagal simpan ' + this.name + ':', e));
        }
        this.onChange();
    }

    remove(id) {
        this.items.delete(id);
        this._persist();
        this.pending.add(id);
        this._persistPending();
        if (this.col) {
            this.col.doc(id).delete()
                .then(() => { this.pending.delete(id); this._persistPending(); })
                .catch(e => console.error('Gagal hapus ' + this.name + ':', e));
        }
        this.onChange();
    }

    attach(col) {
        this.detach();
        this.col = col;
        this.firstSyncDone = false;
        this.unsub = col.onSnapshot(
            { includeMetadataChanges: true },
            snap => this._onSnapshot(snap),
            err => {
                console.error('Listener ' + this.name + ' error:', err);
                setSyncStatus('error');
            }
        );
    }

    detach() {
        if (this.unsub) this.unsub();
        this.unsub = null;
        this.col = null;
    }

    clear() {
        this.items = new Map();
        this.pending = new Set();
        this._persist();
        this._persistPending();
        this.onChange();
    }

    _onSnapshot(snap) {
        if (snap.metadata.fromCache) {
            setSyncStatus('offline');
            return;
        }

        const remote = new Map();
        snap.docs.forEach(d => {
            const item = this.normalize(Object.assign({}, d.data(), { id: d.id }));
            if (item) remote.set(item.id, item);
        });

        if (!this.firstSyncDone) {
            this.firstSyncDone = true;
            const batch = db.batch();
            let changes = 0;

            this.pending.forEach(id => {
                if (remote.has(id)) {
                    batch.delete(this.col.doc(id));
                    remote.delete(id);
                    changes++;
                }
            });
            this.pending.clear();
            this._persistPending();

            this.items.forEach((item, id) => {
                const r = remote.get(id);
                if (!r || (item.updatedAt || 0) > (r.updatedAt || 0)) {
                    batch.set(this.col.doc(id), item);
                    remote.set(id, item);
                    changes++;
                }
            });
            if (changes > 0) batch.commit().catch(e => console.error('Gagal sinkronisasi awal:', e));
        }

        this.items = remote;
        this._persist();
        setSyncStatus('synced');
        this.onChange();
    }
}

function normalizeBookmark(entry) {
    if (typeof entry === 'string') return { id: entry, savedAt: Date.now(), updatedAt: 0 };
    if (!entry || !entry.id) return null;
    return { id: String(entry.id), savedAt: entry.savedAt || Date.now(), updatedAt: entry.updatedAt || 0 };
}

function normalizeContact(entry) {
    if (!entry || !entry.name || !entry.phone) return null;
    return {
        id: entry.id ? String(entry.id) : genId(),
        name: String(entry.name),
        phone: String(entry.phone),
        createdAt: entry.createdAt || Date.now(),
        updatedAt: entry.updatedAt || 0
    };
}

function normalizeHistory(entry) {
    if (!entry || entry.durationSec === undefined) return null;
    return {
        id: entry.id ? String(entry.id) : genId(),
        title: String(entry.title || 'Kejadian'),
        durationSec: Number(entry.durationSec) || 0,
        timestamp: entry.timestamp || Date.now(),
        updatedAt: entry.updatedAt || 0
    };
}

function refreshViews() {
    const visible = id => {
        const el = document.getElementById(id);
        return el && el.style.display !== 'none';
    };
    if (typeof renderList === 'function') renderList();
    if (visible('records-view')) renderRecords();
    if (visible('contact-view')) renderContacts();
    if (visible('history-view')) renderHistory();
}

const bookmarksStore = new SyncedStore('bookmarks', 'p3k_medical_records', normalizeBookmark, refreshViews);
const contactsStore = new SyncedStore('contacts', 'p3k_contacts', normalizeContact, refreshViews);
const historyStore = new SyncedStore('history_logs', 'p3k_history_logs', normalizeHistory, refreshViews);
const allStores = [bookmarksStore, contactsStore, historyStore];

// --- 4. STATUS SINKRONISASI ---
function setSyncStatus(kind) {
    const map = {
        guest:   ['Mode tamu: data tersimpan di perangkat. Masuk untuk mencadangkan.', '#6b7280'],
        offline: ['Offline: data tersimpan di perangkat, dikirim saat online.', '#f59e0b'],
        synced:  ['Tersinkronisasi dengan Cloud', '#10b981'],
        local:   ['Mode Offline (Lokal)', '#f59e0b'],
        error:   ['Sinkronisasi bermasalah, data aman di perangkat.', '#dc2626']
    };
    const entry = map[kind] || map.local;
    ['fb-status', 'fb-status-records', 'fb-status-contact', 'fb-status-history', 'acc-sync-info'].forEach(id => {
        const el = document.getElementById(id);
        if (el) {
            el.textContent = entry[0];
            el.style.color = entry[1];
        }
    });
}

// --- 5. FIREBASE: INISIALISASI & AUTHENTICATION ---
const FIREBASE_VERSION = '10.7.1';
const FIREBASE_CONFIG = {
    apiKey: "AIzaSyC4ENRL4VmdyzwzZynyMofYLJJYKbQLpcc",
    authDomain: "p3k-uts.firebaseapp.com",
    projectId: "p3k-uts",
    storageBucket: "p3k-uts.firebasestorage.app",
    messagingSenderId: "846927718738",
    appId: "1:846927718738:web:0ae301ada36756629bf28b"
};

function loadScriptOnce(src) {
    return new Promise((resolve, reject) => {
        const el = document.createElement('script');
        el.src = src;
        el.onload = resolve;
        el.onerror = () => { el.remove(); reject(new Error('Gagal memuat ' + src)); };
        document.body.appendChild(el);
    });
}

async function loadFirebaseLib(file) {
    try {
        await loadScriptOnce('lib/' + file);
    } catch (e) {
        await loadScriptOnce('https://www.gstatic.com/firebasejs/' + FIREBASE_VERSION + '/' + file);
    }
}

async function initFirebase() {
    if (isFirebaseReady || firebaseStarting) return;
    firebaseStarting = true;
    try {
        if (typeof firebase === 'undefined') await loadFirebaseLib('firebase-app-compat.js');
        if (!firebase.auth) await loadFirebaseLib('firebase-auth-compat.js');
        if (!firebase.firestore) await loadFirebaseLib('firebase-firestore-compat.js');

        if (!firebase.apps.length) firebase.initializeApp(FIREBASE_CONFIG);
        db = firebase.firestore();

        try {
            await db.enablePersistence({ synchronizeTabs: false });
        } catch (e) {
            console.warn('Persistence Firestore tidak aktif:', e.code || e);
        }

        auth = firebase.auth();
        isFirebaseReady = true;
        auth.onAuthStateChanged(onAuthChanged);
    } catch (e) {
        console.error('Firebase Init Error:', e);
        setSyncStatus(currentUser ? 'error' : 'local');
        renderAccount();
    } finally {
        firebaseStarting = false;
    }
}

function onAuthChanged(user) {
    currentUser = user;
    if (user) {
        startCloudFor(user);
    } else {
        stopCloud();
        setSyncStatus('guest');
    }
    renderAccount();
}

function startCloudFor(user) {
    const owner = localStorage.getItem('p3k_owner_uid');
    if (owner && owner !== user.uid) {
        allStores.forEach(s => s.clear());
    }
    localStorage.setItem('p3k_owner_uid', user.uid);
    allStores.forEach(s => s.attach(db.collection('users').doc(user.uid).collection(s.name)));
    setSyncStatus(navigator.onLine ? 'synced' : 'offline');
}

function stopCloud() {
    allStores.forEach(s => s.detach());
}

window.addEventListener('online', initFirebase);

function authErrorMessage(err) {
    const map = {
        'auth/invalid-email': 'Format email tidak valid.',
        'auth/user-not-found': 'Akun tidak ditemukan.',
        'auth/wrong-password': 'Password salah.',
        'auth/invalid-credential': 'Email atau password salah.',
        'auth/email-already-in-use': 'Email sudah terdaftar. Silakan masuk.',
        'auth/weak-password': 'Password minimal 6 karakter.',
        'auth/too-many-requests': 'Terlalu banyak percobaan. Coba lagi nanti.',
        'auth/network-request-failed': 'Tidak ada koneksi internet.',
        'auth/missing-password': 'Password belum diisi.',
        'auth/operation-not-allowed': 'Login email/password belum diaktifkan di Firebase.'
    };
    return map[err && err.code] || 'Terjadi kesalahan. Coba lagi.';
}

function readAuthForm() {
    const email = document.getElementById('acc-email-input').value.trim();
    const password = document.getElementById('acc-pass-input').value;
    if (!email || !password) {
        showToast('Isi email dan password.', 'error');
        return null;
    }
    return { email: email, password: password };
}

function ensureAuthReady() {
    if (!isFirebaseReady || !auth) {
        showToast(navigator.onLine ? 'Menyambungkan ke Firebase, coba lagi sebentar.' : 'Login butuh internet.', 'error');
        initFirebase();
        return false;
    }
    if (!navigator.onLine) {
        showToast('Login butuh internet. Aplikasi tetap bisa dipakai tanpa login.', 'error');
        return false;
    }
    return true;
}

window.authLogin = async function() {
    if (!ensureAuthReady()) return;
    const form = readAuthForm();
    if (!form) return;
    try {
        await auth.signInWithEmailAndPassword(form.email, form.password);
        document.getElementById('acc-pass-input').value = '';
        showToast('Berhasil masuk', 'success');
    } catch (e) {
        showToast(authErrorMessage(e), 'error');
    }
};

window.authRegister = async function() {
    if (!ensureAuthReady()) return;
    const form = readAuthForm();
    if (!form) return;
    try {
        await auth.createUserWithEmailAndPassword(form.email, form.password);
        document.getElementById('acc-pass-input').value = '';
        showToast('Akun berhasil dibuat', 'success');
    } catch (e) {
        showToast(authErrorMessage(e), 'error');
    }
};

window.authResetPassword = async function() {
    if (!ensureAuthReady()) return;
    const email = document.getElementById('acc-email-input').value.trim();
    if (!email) {
        showToast('Isi email dulu untuk reset password.', 'error');
        return;
    }
    try {
        await auth.sendPasswordResetEmail(email);
        showToast('Email reset password terkirim.', 'success');
    } catch (e) {
        showToast(authErrorMessage(e), 'error');
    }
};

window.authLogout = async function() {
    if (!auth) return;
    const lanjut = window.confirm('Keluar dari akun?\n\nTekan OK untuk keluar dan menghapus data di perangkat ini (data tetap aman di akunmu). Tekan Batal untuk tetap masuk.');
    if (!lanjut) return;
    try {
        await auth.signOut();
        allStores.forEach(s => s.clear());
        localStorage.removeItem('p3k_owner_uid');
        showToast('Berhasil keluar', 'info');
    } catch (e) {
        showToast(authErrorMessage(e), 'error');
    }
};

// --- FUNGSI RENDER ACCOUNT (DITAMBAHKAN) ---
function renderAccount() {
    const guestBox = document.getElementById('acc-guest');
    const userBox = document.getElementById('acc-user');
    const note = document.getElementById('acc-note');
    if (!guestBox || !userBox) return;

    if (currentUser) {
        guestBox.style.display = 'none';
        userBox.style.display = 'block';
        document.getElementById('acc-user-email').textContent = currentUser.email || '';
    } else {
        guestBox.style.display = 'block';
        userBox.style.display = 'none';
    
    }
}

// --- 6. NAVIGASI ---
const VIEW_IDS = ['home-view', 'records-view', 'contact-view', 'history-view', 'account-view', 'detail-view'];

window.switchView = function(viewName) {
    VIEW_IDS.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
    });

    const targetView = document.getElementById(viewName + '-view');
    if (targetView) targetView.style.display = 'block';

    document.querySelectorAll('.nav-item').forEach(btn => btn.classList.remove('active'));
    const activeBtn = document.querySelector(`.nav-item[onclick="switchView('${viewName}')"]`);
    if (activeBtn) activeBtn.classList.add('active');

    if (viewName === 'home') {
        lastActiveView = 'home';
        renderList();
    } else if (viewName === 'records') {
        lastActiveView = 'records';
        renderRecords();
    } else if (viewName === 'contact') {
        renderContacts();
    } else if (viewName === 'history') {
        renderHistory();
    } else if (viewName === 'account') {
        renderAccount();
    }

    const fab = document.querySelector('.fab-timer');
    if (fab) fab.style.display = viewName === 'home' ? 'flex' : 'none';

    window.scrollTo(0, 0);
};

// --- 7. RENDERING DATA ---
function renderList() {
    const container = document.getElementById('p3k-list');
    if (!container) return;

    const keyword = document.getElementById('search-input').value.toLowerCase();
    const filteredData = window.PANDUAN_DATA.filter(item =>
        item.judul.toLowerCase().includes(keyword) ||
        item.gejala.toLowerCase().includes(keyword)
    );

    container.innerHTML = '';
    if (filteredData.length === 0) {
        container.innerHTML = '<p style="text-align:center; color:#6b7280; margin-top:20px;">Tidak ada panduan yang cocok.</p>';
        return;
    }

    filteredData.forEach(item => {
        const isSaved = bookmarksStore.has(item.id);
        const card = document.createElement('div');
        card.className = 'card';
        card.innerHTML = `
            <img src="${item.gambar}" class="card-img" alt="${item.judul}" onerror="this.style.display='none'">
            <div class="card-info" onclick="showDetail('${item.id}')">
                <div class="card-title">${item.judul}</div>
                <div class="card-desc">${item.gejala}</div>
            </div>
            <button class="save-btn ${isSaved ? 'filled' : 'outline'}" onclick="toggleSave('${item.id}', ${isSaved})">
                <svg viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"></path>
                </svg>
            </button>
        `;
        container.appendChild(card);
    });
}

function renderRecords() {
    const container = document.getElementById('records-list');
    if (!container) return;

    const savedData = window.PANDUAN_DATA.filter(item => bookmarksStore.has(item.id));
    container.innerHTML = '';

    if (savedData.length === 0) {
        container.innerHTML = `
            <div class="empty-state">
                <div class="empty-state-icon">📭</div>
                <p style="font-size: 16px; font-weight: bold; margin-bottom: 8px;">Belum ada catatan medis</p>
                <p style="font-size: 14px;">Klik ikon bookmark di halaman Panduan untuk menyimpan</p>
            </div>`;
        return;
    }

    savedData.forEach(item => {
        const card = document.createElement('div');
        card.className = 'card';
        card.innerHTML = `
            <img src="${item.gambar}" class="card-img" alt="${item.judul}" onerror="this.style.display='none'">
            <div class="card-info" onclick="showDetail('${item.id}')">
                <div class="card-title">${item.judul}</div>
                <div class="card-desc">${item.gejala}</div>
            </div>
            <button class="delete-btn" onclick="openDeleteConfirmModal('bookmark', '${item.id}', '${escapeHtml(item.judul)}')">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:16px;height:16px;">
                    <path d="M3 6h18M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>
                </svg> Hapus
            </button>
        `;
        container.appendChild(card);
    });
}

function renderContacts() {
    const container = document.getElementById('contact-list');
    if (!container) return;

    container.innerHTML = '';
    const contacts = contactsStore.list().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    if (contacts.length === 0) {
        container.innerHTML = `
            <div class="empty-state">
                <div class="empty-state-icon">📞</div>
                <p style="font-size: 16px; font-weight: bold;">Belum ada kontak darurat</p>
            </div>`;
        return;
    }

    contacts.forEach((contact) => {
        const phoneDial = String(contact.phone).replace(/[^0-9+]/g, '');
        const div = document.createElement('div');
        div.className = 'contact-card';
        div.innerHTML = `
            <div class="contact-info">
                <h3>${escapeHtml(contact.name)}</h3>
                <p>${escapeHtml(contact.phone)}</p>
            </div>
            <div style="display:flex; gap:8px; align-items:center;">
                <button class="call-btn" data-action="call" data-phone="${phoneDial}">
                    <i class="ph ph-phone-call"></i>
                </button>
                <button class="history-delete-btn" data-action="delete-contact" data-id="${escapeHtml(contact.id)}">
                    <i class="ph ph-trash"></i>
                </button>
            </div>
        `;
        container.appendChild(div);
    });

    container.querySelectorAll('[data-action="call"]').forEach(btn => {
        btn.addEventListener('click', function() {
            window.location.href = 'tel:' + this.getAttribute('data-phone');
        });
    });
    container.querySelectorAll('[data-action="delete-contact"]').forEach(btn => {
        btn.addEventListener('click', function() {
            const id = this.getAttribute('data-id');
            const c = contactsStore.get(id);
            if (c) openDeleteConfirmModal('contact', id, c.name);
        });
    });
}

function renderHistory() {
    const container = document.getElementById('history-list');
    if (!container) return;

    container.innerHTML = '';
    const logs = historyStore.list().sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    if (logs.length === 0) {
        container.innerHTML = `
            <div class="empty-state">
                <div class="empty-state-icon">⏱️</div>
                <p style="font-size: 16px; font-weight: bold;">Belum ada riwayat kejadian</p>
                <p style="font-size: 14px;">Gunakan Medical Timer saat menangani korban</p>
            </div>`;
        return;
    }

    logs.forEach((log) => {
        const date = new Date(log.timestamp);
        const dateStr = date.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
        const timeStr = date.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
        const durationStr = log.durationSec >= 60
            ? `${Math.floor(log.durationSec / 60)}m ${log.durationSec % 60}s`
            : `${log.durationSec}s`;
        const isQuickTimer = log.title === 'Timer Darurat Cepat';
        const safeId = escapeHtml(log.id);

        const div = document.createElement('div');
        div.className = 'history-card';
        div.innerHTML = `
            <div class="history-info">
                <div class="history-time">${durationStr}</div>
                <div class="history-title">${escapeHtml(log.title)}</div>
                <div class="history-date">${dateStr} pukul ${timeStr}</div>
            </div>
            <div class="history-actions">
                ${isQuickTimer ? `<button class="history-edit-btn" data-action="edit" data-id="${safeId}"><i class="ph ph-pencil-simple"></i></button>` : ''}
                <button class="history-delete-btn" data-action="delete" data-id="${safeId}">
                    <i class="ph ph-trash"></i>
                </button>
            </div>
        `;
        container.appendChild(div);
    });

    container.querySelectorAll('.history-edit-btn').forEach(btn => {
        btn.addEventListener('click', function(e) {
            e.stopPropagation();
            openEditHistoryModal(this.getAttribute('data-id'));
        });
    });

    container.querySelectorAll('.history-delete-btn').forEach(btn => {
        btn.addEventListener('click', function(e) {
            e.stopPropagation();
            const id = this.getAttribute('data-id');
            const log = historyStore.get(id);
            if (log) openDeleteConfirmModal('history', id, log.title);
        });
    });
}

// --- 8. KONFIRMASI HAPUS (UNIVERSAL) ---
window.openDeleteConfirmModal = function(type, id, name) {
    const modal = document.getElementById('deleteConfirmModal');
    const textEl = document.getElementById('deleteConfirmText');
    const safeName = String(name);

    if (type === 'history') {
        textEl.textContent = `Yakin ingin menghapus riwayat "${safeName}"? Tindakan ini tidak dapat dibatalkan.`;
        pendingDeleteAction = function() {
            historyStore.remove(id);
            showToast('Riwayat dihapus', 'info');
        };
    } else if (type === 'contact') {
        textEl.textContent = `Yakin ingin menghapus kontak "${safeName}"?`;
        pendingDeleteAction = function() {
            contactsStore.remove(id);
            showToast('Kontak dihapus', 'info');
        };
    } else if (type === 'bookmark') {
        textEl.textContent = `Yakin ingin menghapus "${safeName}" dari daftar tersimpan?`;
        pendingDeleteAction = function() {
            toggleSaveDirect(id);
        };
    }

    modal.classList.add('active');
};

window.closeDeleteConfirmModal = function() {
    document.getElementById('deleteConfirmModal').classList.remove('active');
    pendingDeleteAction = null;
};

window.confirmDelete = function() {
    if (pendingDeleteAction) {
        pendingDeleteAction();
        closeDeleteConfirmModal();
    }
};

function toggleSaveDirect(id) {
    bookmarksStore.remove(id);
    showToast('Panduan dihapus dari tersimpan', 'info');
}

// --- 9. EDIT RIWAYAT ---
window.openEditHistoryModal = function(id) {
    const log = historyStore.get(id);
    if (!log) return;
    currentEditHistoryId = id;
    const input = document.getElementById('editHistoryNameInput');
    input.value = log.title;
    document.getElementById('editHistoryModal').classList.add('active');
    setTimeout(() => input.focus(), 100);
};

window.closeEditHistoryModal = function() {
    document.getElementById('editHistoryModal').classList.remove('active');
    currentEditHistoryId = null;
};

window.saveEditHistory = function() {
    const input = document.getElementById('editHistoryNameInput');
    const newName = input.value.trim();

    if (!newName) {
        showToast('Nama kejadian tidak boleh kosong', 'error');
        return;
    }

    const log = currentEditHistoryId ? historyStore.get(currentEditHistoryId) : null;
    if (log) {
        historyStore.put(Object.assign({}, log, { title: newName }));
        closeEditHistoryModal();
        showToast('Nama kejadian berhasil diperbarui', 'success');
    } else {
        showToast('Gagal memperbarui nama', 'error');
    }
};

// --- 10. DETAIL VIEW ---
window.showDetail = function(id) {
    const item = window.PANDUAN_DATA.find(i => i.id === id);
    if (!item) return;

    currentDetailId = id;
    document.getElementById('d-gambar').src = item.gambar;
    document.getElementById('d-judul').textContent = item.judul;
    document.getElementById('d-gejala').textContent = item.gejala;

    const langkahContainer = document.getElementById('d-langkah');
    langkahContainer.innerHTML = '';
    item.langkah.forEach((step, index) => {
        langkahContainer.innerHTML += `
            <div class="step-item">
                <div class="step-num">${index + 1}</div>
                <div class="step-text">${step}</div>
            </div>`;
    });

    switchView('detail');
};

// --- 11. FITUR SIMPAN / BOOKMARK ---
window.toggleSave = function(id, isSaved) {
    if (isSaved) {
        bookmarksStore.remove(id);
        showToast('Panduan dihapus dari tersimpan', 'info');
    } else {
        bookmarksStore.put({ id: id, savedAt: Date.now() });
        showToast('Panduan berhasil disimpan!', 'success');
    }
};

// --- 12. FITUR MEDICAL TIMER ---
window.openTimerModal = function() {
    document.getElementById('timerModal').classList.add('active');
    document.getElementById('timerDisplay').textContent = '00:00';
    document.getElementById('timerStartBtn').disabled = false;
    document.getElementById('timerStopBtn').disabled = true;
    timerSeconds = 0;
};

window.openQuickTimer = function() {
    currentDetailId = null;
    openTimerModal();
};

window.closeTimerModal = function() {
    if (timerInterval) clearInterval(timerInterval);
    document.getElementById('timerModal').classList.remove('active');
};

window.startTimer = function() {
    document.getElementById('timerStartBtn').disabled = true;
    document.getElementById('timerStopBtn').disabled = false;

    timerInterval = setInterval(() => {
        timerSeconds++;
        const m = String(Math.floor(timerSeconds / 60)).padStart(2, '0');
        const s = String(timerSeconds % 60).padStart(2, '0');
        document.getElementById('timerDisplay').textContent = `${m}:${s}`;
    }, 1000);
};

window.stopTimer = function() {
    clearInterval(timerInterval);

    const currentItem = window.PANDUAN_DATA.find(i => i.id === currentDetailId);
    const durationSec = timerSeconds;
    historyStore.put({
        id: genId(),
        title: currentItem ? currentItem.judul : 'Timer Darurat Cepat',
        durationSec: durationSec,
        timestamp: Date.now()
    });

    closeTimerModal();

    const durationStr = durationSec >= 60
        ? `${Math.floor(durationSec / 60)}m ${durationSec % 60}s`
        : `${durationSec}s`;
    showToast(`Timer disimpan: ${durationStr}`, 'success');
};

// --- 13. FITUR KONTAK DARURAT ---
window.openContactModal = function() {
    document.getElementById('contactModal').classList.add('active');
};

window.closeContactModal = function() {
    document.getElementById('contactModal').classList.remove('active');
    document.getElementById('contactNameInput').value = '';
    document.getElementById('contactPhoneInput').value = '';
};

window.saveContact = function() {
    const name = document.getElementById('contactNameInput').value.trim();
    const phone = document.getElementById('contactPhoneInput').value.trim();

    if (!name || !phone) {
        showToast('Mohon isi nama dan nomor telepon.', 'error');
        return;
    }
    if (!/^[0-9+\-\s()]{3,20}$/.test(phone)) {
        showToast('Nomor telepon tidak valid.', 'error');
        return;
    }

    contactsStore.put({ id: genId(), name: name, phone: phone, createdAt: Date.now() });
    closeContactModal();
    showToast('Kontak darurat berhasil disimpan!', 'success');
};

// --- 14. EVENT LISTENERS ---
document.addEventListener('DOMContentLoaded', () => {
    setSyncStatus('guest');
    renderList();
    renderAccount();
    initFirebase();

    const searchInput = document.getElementById('search-input');
    if (searchInput) {
        searchInput.addEventListener('input', renderList);
    }

    document.querySelectorAll('.modal-overlay').forEach(modal => {
        modal.addEventListener('click', (e) => {
            if (e.target === modal) {
                modal.classList.remove('active');
                if (modal.id === 'timerModal' && timerInterval) {
                    clearInterval(timerInterval);
                }
                if (modal.id === 'deleteConfirmModal') {
                    pendingDeleteAction = null;
                }
                if (modal.id === 'editHistoryModal') {
                    currentEditHistoryId = null;
                }
            }
        });
    });

    const confirmDeleteBtn = document.getElementById('confirmDeleteBtn');
    if (confirmDeleteBtn) {
        confirmDeleteBtn.addEventListener('click', window.confirmDelete);
    }
});