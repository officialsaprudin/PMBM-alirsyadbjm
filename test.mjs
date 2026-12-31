import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const htmlPath = path.join(__dirname, 'index.html');
const html = fs.readFileSync(htmlPath, 'utf8');

// 1. Cek sintaks seluruh blok <script>
const scriptMatches = [...html.matchAll(/<script(?:\s+type="module")?>([\s\S]*?)<\/script>/g)];
assert.ok(scriptMatches.length >= 2, 'Harus ada blok script module dan script utama');
for (let i = 0; i < scriptMatches.length; i++) {
    const isModule = scriptMatches[i][0].includes('type="module"');
    const code = isModule
        ? scriptMatches[i][1].replace(/^\s*import\s+.*?;\s*$/gm, '')
        : scriptMatches[i][1];
    new vm.Script(code, { filename: `index.html:script_${i}` });
}

// 2. Cek duplikasi id HTML dan handler inline
const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
const idCounts = new Map();
for (const id of ids) idCounts.set(id, (idCounts.get(id) || 0) + 1);
const dupIds = [...idCounts.entries()].filter(([, count]) => count > 1);
assert.deepEqual(dupIds, [], `Ditemukan ID HTML duplikat: ${JSON.stringify(dupIds)}`);

const allowedBuiltins = new Set(['if', 'document', 'closeModal', 'click', 'focus', 'getElementById']);
for (const m of html.matchAll(/\bon(?:click|change|input|submit)="([^"]+)"/g)) {
    for (const call of m[1].matchAll(/([a-zA-Z_$][\w$]*)\s*\(/g)) {
        const fn = call[1];
        if (allowedBuiltins.has(fn)) continue;
        const exists = new RegExp(`(?:function\\s+${fn}\\s*\\(|window\\.${fn}\\s*=)`).test(html);
        assert.ok(exists, `Handler inline memanggil fungsi yang tidak ditemukan: ${fn}`);
    }
}

// 3. Pastikan kode lama/berbahaya sudah benar-benar hilang
const forbidden = [
    ['is_preview', /is_preview/],
    ['demoAccessPanel', /demoAccessPanel/],
    ['demoUnlockBtn', /demoUnlockBtn/],
    ['quickDemoLogin', /quickDemoLogin/],
    ['demoUnlockForm', /demoUnlockForm/],
    ['dummy phone', /0812-555-1234/],
    ['static SKL date', /31 Agustus 2027/],
    ['wa.includes', /wa\.includes\(waPass\)/],
    ['document.write', /document\.write/],
    ['localStorage pm_role', /localStorage\.getItem\('pmbm_currentRole'\)/]
];
for (const [label, re] of forbidden) {
    assert.ok(!re.test(html), `Masih ditemukan pola terlarang (${label})`);
}

// 3b. Verifikasi struktur UI responsif & aksesibilitas modal/tabel
const modalIds = [
    'modalPaymentProof',
    'modalSchedule',
    'modalGelombang',
    'modalRegisterAccount',
    'modalPrintCard',
    'modalConfirmDelete',
    'modalFormDetail',
    'modalWaveAnnouncement'
];
for (const id of modalIds) {
    assert.ok(new RegExp(`<dialog\\s+id="${id}"`).test(html), `Modal ${id} harus menggunakan <dialog>`);
    assert.ok(!new RegExp(`<div\\s+id="${id}"`).test(html), `Modal ${id} tidak boleh memakai <div>`);
}
assert.ok(/<div[^>]*tabindex="0"[^>]*role="region"[^>]*class="table-wrapper"/.test(html), 'Tabel admin harus dibungkus .table-wrapper dengan tabindex="0" dan role="region"');
for (const navId of ['floatingNavbar', 'floatingPill', 'primaryNavList', 'mobileBottomNav', 'mobileBottomNavList']) {
    assert.ok(new RegExp(`id="${navId}"`).test(html), `Elemen navigasi #${navId} harus ada`);
}
assert.ok(/<meta\s+name="color-scheme"\s+content="light dark">/.test(html), 'Meta color-scheme default light dark harus ada');
assert.ok(/id="themeToggleBtn"/.test(html), 'Tombol toggle tema #themeToggleBtn harus ada');
assert.ok(/id="langToggleBtn"/.test(html), 'Tombol toggle bahasa #langToggleBtn harus ada');
assert.ok(html.includes('data-i18n='), 'Elemen HTML harus memiliki atribut data-i18n');
for (const contrastSelector of [
    '.text-emerald-950',
    '.text-amber-950',
    '.text-rose-900',
    '.bg-emerald-200',
    '.bg-amber-200',
    '.text-emerald-600',
    '.text-blue-600',
    '@media (forced-colors: active)'
]) {
    assert.ok(html.includes(contrastSelector), `Aturan kontras adaptif untuk ${contrastSelector} harus ada`);
}

// 4. Uji unit fungsi inti di sandbox VM
const mainScript = scriptMatches[scriptMatches.length - 1][1];
const elements = {};
const makeClassList = (initial = []) => {
    const set = new Set(initial);
    return {
        add(...cls) { cls.forEach(c => set.add(c)); },
        remove(...cls) { cls.forEach(c => set.delete(c)); },
        toggle(c, force) {
            if (force === undefined) {
                if (set.has(c)) { set.delete(c); return false; }
                set.add(c); return true;
            }
            if (force) set.add(c); else set.delete(c);
            return Boolean(force);
        },
        contains(c) { return set.has(c); }
    };
};
const makeEl = (extra = {}) => {
    const attrs = { ...(extra.attributes || {}) };
    return {
        innerText: '',
        textContent: '',
        innerHTML: '',
        value: '',
        placeholder: '',
        className: '',
        options: [],
        dataset: {},
        attributes: attrs,
        getAttribute(k) { return this.attributes[k] ?? null; },
        setAttribute(k, v) { this.attributes[k] = String(v); },
        classList: makeClassList(),
        ...extra
    };
};
const sessionMap = new Map();
const localMap = new Map();
const colorSchemeMeta = { content: 'light dark' };
let mockSystemDark = false;
const savedDocs = [];
let savedSettingsCalls = 0;
let lastBlob = null;
const lastLinkAttrs = {};

const sandbox = {
    window: {
        addEventListener: () => {},
        scrollTo: () => {},
        matchMedia: (q) => ({ matches: q.includes('dark') ? mockSystemDark : !mockSystemDark }),
        db: {},
        doc: (_db, col, id) => ({ col, id }),
        setDoc: async (ref, data) => {
            if (ref.col === 'applicants') savedDocs.push({ id: ref.id, data: structuredClone(data) });
            if (ref.col === 'settings') savedSettingsCalls++;
        }
    },
    document: {
        documentElement: { lang: 'id' },
        title: '',
        getElementById: (id) => elements[id] || null,
        querySelector: (sel) => (sel === 'meta[name="color-scheme"]' ? colorSchemeMeta : null),
        querySelectorAll: (sel) => {
            if (sel === '[data-i18n]') return Object.values(elements).filter(el => el.getAttribute('data-i18n') !== null);
            if (sel === '[data-i18n-placeholder]') return Object.values(elements).filter(el => el.getAttribute('data-i18n-placeholder') !== null);
            return [];
        },
        createElement: (tag) => makeEl({
            tagName: tag,
            style: {},
            setAttribute(k, v) { lastLinkAttrs[k] = v; },
            appendChild() {},
            click() {},
            select() {}
        }),
        body: { appendChild() {}, removeChild() {} },
        activeElement: null
    },
    localStorage: {
        getItem: (k) => (localMap.has(k) ? localMap.get(k) : null),
        setItem: (k, v) => localMap.set(k, String(v)),
        removeItem: (k) => localMap.delete(k)
    },
    sessionStorage: {
        getItem: (k) => (sessionMap.has(k) ? sessionMap.get(k) : null),
        setItem: (k, v) => sessionMap.set(k, String(v)),
        removeItem: (k) => sessionMap.delete(k)
    },
    navigator: {},
    console,
    URL: { createObjectURL: () => 'blob:test', revokeObjectURL: () => {} },
    Blob: function (parts, opts = {}) {
        this.parts = parts;
        this.type = opts.type || '';
        this.size = parts.reduce((sum, p) => sum + (p?.length ?? String(p).length), 0);
        lastBlob = this;
    },
    TextEncoder,
    Uint8Array,
    DataView,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    JSON,
    Number,
    String,
    Array,
    Object,
    Boolean,
    Set,
    Promise
};
sandbox.window.window = sandbox.window;
vm.createContext(sandbox);
vm.runInContext(mainScript, sandbox);

// 4a. Utilitas dasar & format tanggal
assert.equal(sandbox.normalizePhone('+62 812-555-1234'), '08125551234');
assert.equal(sandbox.escapeHtml('<img src=x onerror="x">'), '&lt;img src=x onerror=&quot;x&quot;&gt;');
assert.equal(sandbox.formatDateLongId('2026-11-27'), '27 November 2026');

// 4b. Ekspor Excel (.xlsx): sanitasi teks, ZIP header, XML rapi, freeze pane, autofilter, skor 0
assert.equal(sandbox.sanitizeExcelText('=CMD()'), "'=CMD()");
assert.equal(sandbox.sanitizeExcelText('+123'), "'+123");
assert.equal(sandbox.sanitizeExcelText('-123'), "'-123");
assert.equal(sandbox.sanitizeExcelText('@SUM(A1)'), "'@SUM(A1)");
assert.equal(sandbox.sanitizeExcelText('A\x00B\x07C\nD'), 'ABC D');
assert.equal(sandbox.sanitizeExcelText('6371011405190002'), '6371011405190002');
assert.equal(sandbox.sanitizeExcelText('081234567890'), '081234567890');

const xlsxWaves = [
    { id: 'wave-1', name: 'Gelombang 1 T.A. 2027/2028', startDate: '2026-08-01', endDate: '2026-11-02', totalQuota: 120, fee: 200000, status: 'OPEN' }
];
const xlsxApplicants = [
    {
        id: 'PMBM-2027-001',
        waveId: 'wave-1',
        name: '=CMD()',
        nik: '6371011405190002',
        gender: 'Laki-laki',
        birthPlace: 'Banjarmasin',
        birthDate: '2020-05-14',
        sekolahAsal: 'TK <Al-Falah> & "Ceria"',
        statusAbk: 'Non-ABK / Reguler',
        ayah: 'Ahmad',
        ibu: 'Siti',
        wa: '08125551234',
        alamat: 'Jl. Sulawesi No. 5',
        paymentStatus: 'VERIFIED',
        scheduleDate: '2027-08-22',
        scheduleTime: '08:30 WITA',
        totalScore: 0,
        scoreJilid: 'Tartili Jilid 3',
        recommendation: 'Lulus',
        finalStatus: 'LULUS'
    }
];
const xlsxBytes = sandbox.buildApplicantsXlsxBytes(xlsxApplicants, xlsxWaves);
assert.ok(xlsxBytes instanceof Uint8Array);
assert.deepEqual([...xlsxBytes.slice(0, 4)], [0x50, 0x4B, 0x03, 0x04]);

const xlsxText = new TextDecoder().decode(xlsxBytes);
for (const entryName of [
    '[Content_Types].xml',
    '_rels/.rels',
    'xl/workbook.xml',
    'xl/_rels/workbook.xml.rels',
    'xl/styles.xml',
    'xl/worksheets/sheet1.xml'
]) {
    assert.ok(xlsxText.includes(entryName), `Arsip XLSX harus berisi ${entryName}`);
}
assert.ok(xlsxText.includes('patternType="gray125"'));
assert.ok(xlsxText.includes('ySplit="4"'));
assert.ok(xlsxText.includes('<autoFilter ref="A4:S5"/>'));
assert.ok(xlsxText.includes('<mergeCell ref="A1:S1"/>'));
assert.ok(xlsxText.includes('&apos;=CMD()'));
assert.ok(xlsxText.includes('TK &lt;Al-Falah&gt; &amp; &quot;Ceria&quot;'));
assert.ok(xlsxText.includes('6371011405190002'));
assert.ok(xlsxText.includes('08125551234'));
assert.ok(xlsxText.includes('<v>0</v>'));

vm.runInContext(`applicantsData = ${JSON.stringify(xlsxApplicants)}; wavesList = ${JSON.stringify(xlsxWaves)};`, sandbox);
sandbox.exportDataToXLSX();
assert.ok(lastLinkAttrs.download && lastLinkAttrs.download.endsWith('.xlsx'), 'Nama file unduhan harus .xlsx');
assert.equal(lastBlob.type, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');

// 4c. Kuota angka & teks + gelombang berjalan
const waves = [
    { id: 'wave-1', name: 'Gelombang 1', startDate: '2026-08-01', endDate: '2026-11-02', totalQuota: 120, fee: 200000, status: 'OPEN' },
    { id: 'wave-2', name: 'Gelombang 2', startDate: '2026-11-23', endDate: '2027-04-12', totalQuota: 'Ditutup jika penuh', fee: 250000, status: 'OPEN' }
];
assert.equal(sandbox.isNumericQuota('120'), true);
assert.equal(sandbox.isNumericQuota('Ditutup jika penuh'), false);
assert.equal(sandbox.getWaveEffectiveStatus(waves[0], '2026-11-27', { 'wave-1': 10 }), 'EXPIRED');
assert.equal(sandbox.getWaveEffectiveStatus(waves[1], '2026-11-27', { 'wave-2': 10 }), 'OPEN');
assert.equal(sandbox.getRunningWave('2026-11-27', waves, { 'wave-1': 10, 'wave-2': 10 }).id, 'wave-2');

// 4d. Pindah gelombang di tabel admin
vm.runInContext(`
    wavesList = [
        { id: 'wave-1', name: 'Gelombang 1', startDate: '2026-08-01', endDate: '2026-11-02', totalQuota: 120, fee: 200000, status: 'OPEN' },
        { id: 'wave-2', name: 'Gelombang 2', startDate: '2026-11-23', endDate: '2027-04-12', totalQuota: 54, fee: 200000, status: 'OPEN' }
    ];
    applicantsData = [
        { id: 'PMBM-2027-026', name: 'Zarian Umar', waveId: 'wave-1', waveName: 'Gelombang 1', wa: '081200000001', paymentStatus: 'VERIFIED', finalStatus: 'MENUNGGU' }
    ];
    waveCounts = { 'wave-1': 1, 'wave-2': 0 };
`, sandbox);
await sandbox.window.updateApplicantWave('PMBM-2027-026', 'wave-2');
assert.equal(vm.runInContext("applicantsData[0].waveId", sandbox), 'wave-2');
assert.equal(vm.runInContext("waveCounts['wave-2']", sandbox), 1);
assert.ok(savedSettingsCalls >= 1);

// 4e. handleFormSubmit: tolak jika KK/Akta belum ada, lalu sukses dan sinkron sessionStorage WA
elements.inputNoWa = makeEl({ value: '0812-9999-8888' });
vm.runInContext(`loggedInUserId = 'PMBM-2027-026';`, sandbox);
const beforeSaves = savedDocs.length;
await sandbox.handleFormSubmit({ preventDefault() {} });
assert.equal(savedDocs.length, beforeSaves, 'Form tanpa KK/Akta tidak boleh tersimpan');

vm.runInContext(`applicantsData[0].kkFileBase64 = 'data:image/jpeg;base64,AA=='; applicantsData[0].aktaFileBase64 = 'data:image/jpeg;base64,AA==';`, sandbox);
await sandbox.handleFormSubmit({ preventDefault() {} });
assert.equal(savedDocs.length, beforeSaves + 1);
assert.equal(sessionMap.get('pmbm_userWa'), '081299998888');

// 4f. renderAsesmenCandidates tidak macet jika kandidat terpilih dihapus
elements.asesmenCandidateList = makeEl();
elements.asesmenTargetName = makeEl();
elements.asesmenTargetDetail = makeEl();
elements.asesmenStatusBadge = makeEl();
vm.runInContext(`
    selectedAsesmenCandidateId = 'PMBM-TERHAPUS';
    renderAsesmenCandidates();
`, sandbox);
assert.equal(vm.runInContext('selectedAsesmenCandidateId', sandbox), 'PMBM-2027-026');

vm.runInContext(`
    applicantsData = [];
    renderAsesmenCandidates();
`, sandbox);
assert.equal(vm.runInContext('selectedAsesmenCandidateId', sandbox), null);
assert.equal(elements.asesmenTargetName.innerText, 'Belum Ada Peserta');

// 4g. saveGelombangSetting menolak rentang tanggal terbalik
elements.inputGelombangName = makeEl({ value: 'Gelombang Uji' });
elements.inputGelombangStartDate = makeEl({ value: '2026-12-10' });
elements.inputGelombangEndDate = makeEl({ value: '2026-12-01' });
elements.inputGelombangQuota = makeEl({ value: '60' });
elements.inputGelombangFee = makeEl({ value: '200000' });
elements.inputGelombangStatus = makeEl({ value: 'OPEN' });
elements.inputBankName = makeEl({ value: 'Bank' });
elements.inputBankHolder = makeEl({ value: 'Yayasan' });
elements.inputAccountNo = makeEl({ value: '123' });
vm.runInContext(`selectedWaveId = 'wave-1';`, sandbox);
const saveOk = await sandbox.saveGelombangSetting();
assert.equal(saveOk, false);

// 4h. renderAdminTable menghasilkan kartu responsif (th scope="row" + data-label) & openModal/closeModal kompatibel <dialog> + fallback
elements.adminTableBody = makeEl();
vm.runInContext(`
    applicantsData = [
        { id: 'PMBM-2027-030', name: 'Aisyah', nik: '6371010101200001', ayah: 'Ahmad', wa: '081234567890', waveId: 'wave-1', paymentStatus: 'VERIFIED', finalStatus: 'MENUNGGU' }
    ];
    renderAdminTable();
`, sandbox);
assert.ok(elements.adminTableBody.innerHTML.includes('<th scope="row"'), 'Baris tabel harus memakai <th scope="row">');
assert.ok(elements.adminTableBody.innerHTML.includes('data-label="Calon Murid"'), 'Sel tabel harus memiliki data-label untuk tampilan HP');

elements.modalSchedule = makeEl({
    open: false,
    showModal() { this.open = true; },
    close() { this.open = false; }
});
sandbox.openModal('modalSchedule');
assert.equal(elements.modalSchedule.open, true);
sandbox.closeModal('modalSchedule');
assert.equal(elements.modalSchedule.open, false);

// 4i. Floating Pill Navbar & Mobile Floating Bottom Tab rendering + shrink state
elements.primaryNavList = makeEl();
elements.mobileBottomNavList = makeEl();
elements.floatingPill = makeEl();

for (const role of ['LOGIN', 'USER', 'ADMIN', 'ASESMEN']) {
    sandbox.renderNavigation(role);
    assert.ok(elements.primaryNavList.innerHTML.includes('aria-current="page"'), `Desktop nav (${role}) harus memiliki aria-current="page"`);
    assert.ok(elements.mobileBottomNavList.innerHTML.includes('aria-current="page"'), `Mobile bottom tab (${role}) harus memiliki aria-current="page"`);
}

sandbox.updateNavbarScrollState(120);
assert.equal(elements.floatingPill.classList.contains('is-scrolled'), true);
sandbox.updateNavbarScrollState(10);
assert.equal(elements.floatingPill.classList.contains('is-scrolled'), false);

// 4j. Mode Malam / Terang: dua-keadaan dengan persistensi & fallback OS
mockSystemDark = false;
localMap.clear();
colorSchemeMeta.content = 'light dark';

assert.equal(sandbox.toggleTheme(), 'dark');
assert.equal(localMap.get('color-scheme'), 'dark');
assert.equal(colorSchemeMeta.content, 'dark');

// Saat OS berubah menjadi gelap, nilai 'dark' tersimpan tetap dipertahankan
mockSystemDark = true;
assert.equal(localMap.get('color-scheme'), 'dark');

// Saat OS kembali terang lalu user toggle, tema kembali ke 'light dark' dan key dihapus
mockSystemDark = false;
assert.equal(sandbox.toggleTheme(), 'light dark');
assert.equal(localMap.has('color-scheme'), false);
assert.equal(colorSchemeMeta.content, 'light dark');

// 4k. Opsi Keputusan Akhir: Tidak Lulus (Bisa Tes Ulang Gelombang Berikutnya / Gelombang 2)
elements.adminTableBody = makeEl();
elements.userResultCard = makeEl();
elements.userResultContent = makeEl();
elements.step5Badge = makeEl();
elements.step5Subtext = makeEl();
vm.runInContext(`
    applicantsData = [
        { id: 'PMBM-2027-031', name: 'Rizky', nik: '6371010101200002', ayah: 'Budi', wa: '081234567891', waveId: 'wave-1', paymentStatus: 'VERIFIED', finalStatus: 'TIDAK LULUS - TES ULANG' }
    ];
    loggedInUserId = 'PMBM-2027-031';
    renderAdminTable();
    updateUserViewState();
`, sandbox);
assert.ok(elements.adminTableBody.innerHTML.includes('<option value="TIDAK LULUS - TES ULANG"'), 'Dropdown Keputusan Akhir harus memuat opsi tes ulang');
assert.ok(elements.userResultContent.innerHTML.includes('DIPERTIMBANGKAN DENGAN TES ULANG DI GELOMBANG SELANJUTNYA'), 'Kartu hasil user harus menampilkan keterangan tes ulang gelombang selanjutnya');
assert.equal(elements.step5Subtext.innerText, 'Dipertimbangkan (Tes Ulang)');
assert.equal(sandbox.isRetestFinalStatus('TIDAK LULUS - TES ULANG GELOMBANG 1'), true);

const retestXlsx = new TextDecoder().decode(sandbox.buildApplicantsXlsxBytes(vm.runInContext('applicantsData', sandbox), xlsxWaves));
assert.ok(retestXlsx.includes('Dipertimbangkan dengan Tes Ulang di Gelombang Selanjutnya'), 'Ekspor XLSX harus menampilkan label dipertimbangkan dengan tes ulang');

// 4l. Bilingual UI toggle (Bahasa Indonesia <-> English) tanpa mengubah database / ekspor XLSX
elements.langToggleBtn = makeEl();
elements.langToggleLabel = makeEl();
elements.primaryNavList = makeEl();
elements.mobileBottomNavList = makeEl();
elements.mockLogoutSpan = makeEl({ textContent: 'Keluar', attributes: { 'data-i18n': 'header.logout' } });
elements.mockSearchInput = makeEl({ placeholder: 'Cari nama murid, No. Reg, wali, atau WA...', attributes: { 'data-i18n-placeholder': 'admin.searchPh' } });

vm.runInContext(`
    currentRole = 'LOGIN';
    toggleLanguage();
`, sandbox);

assert.equal(vm.runInContext('currentLang', sandbox), 'en');
assert.equal(localMap.get('pmbm_lang'), 'en');
assert.equal(sandbox.document.documentElement.lang, 'en');
assert.equal(elements.langToggleLabel.innerText, 'EN');
assert.equal(elements.mockLogoutSpan.textContent, 'Log Out');
assert.equal(elements.mockSearchInput.placeholder, 'Search student name, Reg No, parent, or WA...');
assert.ok(elements.primaryNavList.innerHTML.includes('Sign In'), 'Navigasi harus diterjemahkan ke bahasa Inggris');

vm.runInContext(`
    renderAdminTable();
    updateUserViewState();
`, sandbox);
assert.ok(elements.adminTableBody.innerHTML.includes('<option value="TIDAK LULUS - TES ULANG"'), 'Value database opsi keputusan akhir harus tetap tidak berubah');
assert.ok(elements.adminTableBody.innerHTML.includes('Under Consideration (Retest in Next Wave)'), 'Label dropdown keputusan akhir harus terjemahan bahasa Inggris');
assert.ok(elements.userResultContent.innerHTML.includes('UNDER CONSIDERATION — RETEST IN NEXT WAVE'), 'Kartu hasil user harus tampil dalam bahasa Inggris');

const retestXlsxInEnUi = new TextDecoder().decode(sandbox.buildApplicantsXlsxBytes(vm.runInContext('applicantsData', sandbox), xlsxWaves));
assert.ok(retestXlsxInEnUi.includes('Dipertimbangkan dengan Tes Ulang di Gelombang Selanjutnya'), 'Ekspor XLSX harus tetap menggunakan label resmi bahasa Indonesia');

vm.runInContext('toggleLanguage()', sandbox);
assert.equal(vm.runInContext('currentLang', sandbox), 'id');
assert.equal(localMap.get('pmbm_lang'), 'id');
assert.equal(sandbox.document.documentElement.lang, 'id');
assert.equal(elements.langToggleLabel.innerText, 'ID');
assert.equal(elements.mockLogoutSpan.textContent, 'Keluar');
assert.equal(elements.mockSearchInput.placeholder, 'Cari nama murid, No. Reg, wali, atau WA...');

// 4m. Kolom Aksi ringkas berbasis native Popover + CSS Anchor Positioning (@supports)
assert.ok(html.includes('@supports (position-area: block-end)'), 'Aturan CSS Anchor Positioning popover harus ada di dalam @supports');
assert.ok(html.includes('position-area: block-end span-inline-start'), 'Popover menu harus memakai keyword logis untuk position-area');
assert.ok(html.includes('position-try-fallbacks: flip-block, flip-inline, flip-block flip-inline'), 'Popover menu harus memiliki fallback agar tidak terpotong di tepi viewport');
assert.ok(html.includes(':is(:popover-open, .\\:popover-open)'), 'Popover style harus mendukung fallback polyfill');
assert.ok(html.includes('Object.hasOwn(HTMLElement.prototype, "popover")'), 'Polyfill popover harus dimuat bersyarat');

vm.runInContext('renderAdminTable()', sandbox);
assert.ok(elements.adminTableBody.innerHTML.includes('popovertarget="action-panel-PMBM-2027-031"'), 'Kolom Aksi harus memakai trigger popover ringkas');
assert.ok(elements.adminTableBody.innerHTML.includes('popover="auto" class="action-popover-panel"'), 'Panel aksi harus memakai popover="auto"');
assert.ok(!elements.adminTableBody.innerHTML.includes('role="menu"'), 'Pola button-group popover tidak boleh memakai role="menu" tanpa keyboard contract');
assert.ok(!elements.adminTableBody.innerHTML.includes('aria-haspopup'), 'Trigger button-group popover tidak boleh memakai aria-haspopup');
assert.ok(elements.adminTableBody.innerHTML.includes('Lihat Bukti Transfer'), 'Item popover dalam mode ID harus berbahasa Indonesia');

let hiddenPopover = false;
elements['action-panel-test'] = makeEl({ hidePopover() { hiddenPopover = true; } });
sandbox.closeActionPopover('action-panel-test');
assert.equal(hiddenPopover, true);
sandbox.closeActionPopover('action-panel-tidak-ada');

// 4n. Perbaikan role Evaluator (ASESMEN): Numerasi (30) + Literasi (30) + Hijaiyah (40) = 100, dropdown wawancara, anti-reset snapshot, validasi, partial payload, state kosong
assert.ok(html.includes('<select id="scoreKomitmen"'), 'Komitmen Pendampingan Belajar harus memakai dropdown <select>');
assert.ok(html.includes('<select id="scoreKesepahaman"'), 'Kesepahaman Program Madrasah harus memakai dropdown <select>');
assert.equal(vm.runInContext("I18N_EN['ases.sec1ScaleHint']", sandbox), 'Max Total: 100 (30 + 30 + 40)');
assert.equal(vm.runInContext("I18N_EN['ases.sec2Hint']", sandbox), 'Qualitative Assessment');
assert.equal(vm.runInContext("I18N_EN['ases.motorikTitle']", sandbox), 'Numeracy Skills (Max. 30)');
assert.equal(vm.runInContext("I18N_EN['ases.bahasaTitle']", sandbox), 'Literacy Skills (Max. 30)');
assert.equal(vm.runInContext("I18N_EN['ases.scoreLabel']", sandbox), 'Score (0–40) *');

elements.asesmenFormFields = makeEl({ disabled: false });
elements.asesmenDetailBtn = makeEl();
elements.asesmenAbkNotice = makeEl();
elements.asesmenSearchInput = makeEl({ value: '' });
elements.asesmenStatusFilter = makeEl({ value: 'ALL' });
elements.scoreMotorik = makeEl();
elements.scoreBahasa = makeEl();
elements.scoreHijaiyah = makeEl();
elements.scoreJilid = makeEl();
elements.scoreKomitmen = makeEl();
elements.scoreKesepahaman = makeEl();
elements.asesmenNotes = makeEl();
elements.asesmenRecommendation = makeEl();
elements.asesmenSubmitBtn = makeEl({ disabled: false });

vm.runInContext(`
    applicantsData = [
        { id: 'PMBM-2027-041', name: 'Aulia', ayah: 'Hasan', paymentStatus: 'VERIFIED', finalStatus: 'MENUNGGU', statusAbk: 'Speech Delay', detailAbk: 'Butuh pendampingan' },
        { id: 'PMBM-2027-042', name: 'Bima', ayah: 'Dedi', paymentStatus: 'VERIFIED', finalStatus: 'MENUNGGU', scoreMotorik: 25, scoreBahasa: 28, scoreHijaiyah: 35, scoreKomitmen: 'Sangat Berkomitmen (Rutin Setiap Hari)', scoreKesepahaman: 'Sangat Sepaham & Mendukung Penuh', totalScore: 88, scoreCompleted: true }
    ];
    selectedAsesmenCandidateId = 'PMBM-2027-041';
    lastPopulatedAsesmenId = null;
    renderAsesmenCandidates();
`, sandbox);

assert.equal(elements.scoreMotorik.value, '');
assert.equal(elements.asesmenAbkNotice.classList.contains('hidden'), false);
assert.ok(elements.asesmenAbkNotice.innerText.includes('Speech Delay'));

// Simulasikan Evaluator sedang mengetik lalu terjadi update snapshot / render ulang
elements.scoreMotorik.value = '25';
vm.runInContext('renderAsesmenCandidates()', sandbox);
assert.equal(elements.scoreMotorik.value, '25', 'Input Evaluator tidak boleh ter-reset saat sync snapshot');

// Simulasikan input tidak valid (kosong & melebihi batas 30/30/40) -> tidak boleh memanggil setDoc
const docsBeforeInvalid = savedDocs.length;
await sandbox.handleAsesmenSubmit({ preventDefault() {} });
assert.equal(savedDocs.length, docsBeforeInvalid, 'Nilai kosong tidak boleh tersimpan');

elements.scoreMotorik.value = '35';
elements.scoreBahasa.value = '30';
elements.scoreHijaiyah.value = '40';
elements.scoreKomitmen.value = 'Sangat Berkomitmen (Rutin Setiap Hari)';
elements.scoreKesepahaman.value = 'Sangat Sepaham & Mendukung Penuh';
await sandbox.handleAsesmenSubmit({ preventDefault() {} });
assert.equal(savedDocs.length, docsBeforeInvalid, 'Nilai Numerasi > 30 tidak boleh tersimpan');

elements.scoreMotorik.value = '30';
elements.scoreHijaiyah.value = '45';
await sandbox.handleAsesmenSubmit({ preventDefault() {} });
assert.equal(savedDocs.length, docsBeforeInvalid, 'Nilai Hijaiyah > 40 tidak boleh tersimpan');

// Dropdown wawancara belum dipilih -> tidak boleh tersimpan
elements.scoreHijaiyah.value = '40';
elements.scoreKomitmen.value = '';
await sandbox.handleAsesmenSubmit({ preventDefault() {} });
assert.equal(savedDocs.length, docsBeforeInvalid, 'Dropdown wawancara wajib dipilih sebelum simpan');

// Isi nilai valid (30 + 0 + 40 = 70) -> hanya field asesmen yang dikirim ke Firestore
elements.scoreMotorik.value = '30';
elements.scoreBahasa.value = '0';
elements.scoreHijaiyah.value = '40';
elements.scoreKomitmen.value = 'Sangat Berkomitmen (Rutin Setiap Hari)';
elements.scoreKesepahaman.value = 'Sangat Sepaham & Mendukung Penuh';
elements.scoreJilid.value = 'Tartili Jilid 2';
elements.asesmenNotes.value = 'Siap masuk';
elements.asesmenRecommendation.value = 'Lulus';
await sandbox.handleAsesmenSubmit({ preventDefault() {} });
assert.equal(savedDocs.length, docsBeforeInvalid + 1);
assert.deepEqual(Object.keys(savedDocs[savedDocs.length - 1].data).sort(), [
    'asesmenNotes',
    'recommendation',
    'scoreBahasa',
    'scoreCompleted',
    'scoreHijaiyah',
    'scoreJilid',
    'scoreKesepahaman',
    'scoreKomitmen',
    'scoreMotorik',
    'totalScore'
]);
assert.equal(savedDocs[savedDocs.length - 1].data.scoreBahasa, 0);
assert.equal(savedDocs[savedDocs.length - 1].data.scoreKomitmen, 'Sangat Berkomitmen (Rutin Setiap Hari)');
assert.equal(savedDocs[savedDocs.length - 1].data.scoreKesepahaman, 'Sangat Sepaham & Mendukung Penuh');
assert.equal(savedDocs[savedDocs.length - 1].data.totalScore, 70);

// Nilai maksimum (30 + 30 + 40 = 100)
elements.scoreBahasa.value = '30';
await sandbox.handleAsesmenSubmit({ preventDefault() {} });
assert.equal(savedDocs[savedDocs.length - 1].data.totalScore, 100);

// Daftar kosong -> form nonaktif & state aman
vm.runInContext('applicantsData = []; renderAsesmenCandidates();', sandbox);
assert.equal(elements.asesmenFormFields.disabled, true);
assert.equal(vm.runInContext('selectedAsesmenCandidateId', sandbox), null);

// 4o. Akun penguji terkunci per bidang + simpan transaksional paralel tanpa saling menimpa
assert.equal(sandbox.normalizeAsesmenBidang('numerasi'), 'NUMERASI');
assert.equal(sandbox.normalizeAsesmenBidang('  hijaiyah '), 'HIJAIYAH');
assert.equal(sandbox.normalizeAsesmenBidang('tidak_valid'), 'ALL');
assert.equal(sandbox.normalizeAsesmenBidang(null), 'ALL');

elements.asesmenSec1Fieldset = makeEl();
elements.asesmenCardNumerasi = makeEl();
elements.asesmenCardLiterasi = makeEl();
elements.asesmenCardHijaiyah = makeEl();
elements.asesmenSec2Fieldset = makeEl();
elements.asesmenRecWrapper = makeEl();
elements.asesmenRoleBadgeText = makeEl();

const txServerDoc = { id: 'PMBM-2027-050', name: 'Fathan', ayah: 'Ridwan', paymentStatus: 'VERIFIED', finalStatus: 'MENUNGGU' };
const txWrites = [];
sandbox.window.runTransaction = async (_db, fn) => fn({
    get: async () => ({ exists: () => true, data: () => structuredClone(txServerDoc) }),
    set: (_ref, data) => {
        txWrites.push(structuredClone(data));
        Object.assign(txServerDoc, structuredClone(data));
    }
});

// 1) Penguji Numerasi login & menilai
vm.runInContext(`
    staffVerifiedRole = 'ASESMEN';
    staffAsesmenBidang = 'NUMERASI';
    applicantsData = [JSON.parse('${JSON.stringify(txServerDoc)}')];
    selectedAsesmenCandidateId = 'PMBM-2027-050';
    lastPopulatedAsesmenId = null;
    renderAsesmenCandidates(true);
`, sandbox);
assert.equal(elements.asesmenCardNumerasi.classList.contains('hidden'), false);
assert.equal(elements.asesmenCardLiterasi.classList.contains('hidden'), true);
assert.equal(elements.asesmenCardHijaiyah.classList.contains('hidden'), true);
assert.equal(elements.asesmenSec2Fieldset.classList.contains('hidden'), true);
assert.equal(elements.scoreMotorik.disabled, false);
assert.equal(elements.scoreBahasa.disabled, true);
assert.equal(elements.scoreKomitmen.disabled, true);
assert.equal(elements.asesmenRoleBadgeText.innerText, 'Penguji Numerasi');

elements.scoreMotorik.value = '30';
await sandbox.handleAsesmenSubmit({ preventDefault() {} });
assert.deepEqual(Object.keys(txWrites[txWrites.length - 1]).sort(), ['scoreCompleted', 'scoreMotorik', 'totalScore']);
assert.equal(txServerDoc.totalScore, 30);
assert.equal(txServerDoc.scoreCompleted, false);
assert.equal(sandbox.isCandidateDoneForBidang(txServerDoc, 'NUMERASI'), true);
assert.equal(sandbox.isCandidateDoneForBidang(txServerDoc, 'LITERASI'), false);

// Tabel admin menampilkan skor parsial sebagai Proses
elements.adminTableBody = makeEl();
vm.runInContext(`applicantsData = [JSON.parse('${JSON.stringify(txServerDoc)}')]; renderAdminTable();`, sandbox);
assert.ok(elements.adminTableBody.innerHTML.includes('(Proses)'), 'Skor parsial harus berstatus Proses sebelum seluruh bidang lengkap');

// 2) Penguji Literasi mengisi murid yang SAMA (tanpa memiliki nilai Numerasi di memori lokal lama)
vm.runInContext(`
    staffAsesmenBidang = 'LITERASI';
    applicantsData = [{ id: 'PMBM-2027-050', name: 'Fathan', ayah: 'Ridwan', paymentStatus: 'VERIFIED', finalStatus: 'MENUNGGU' }];
    lastPopulatedAsesmenId = null;
    renderAsesmenCandidates(true);
`, sandbox);
elements.scoreBahasa.value = '30';
await sandbox.handleAsesmenSubmit({ preventDefault() {} });
assert.deepEqual(Object.keys(txWrites[txWrites.length - 1]).sort(), ['scoreBahasa', 'scoreCompleted', 'totalScore']);
assert.equal(txServerDoc.scoreMotorik, 30, 'Nilai Numerasi dari penguji lain tidak boleh hilang');
assert.equal(txServerDoc.totalScore, 60);
assert.equal(txServerDoc.scoreCompleted, false);

// 3) Penguji Hijaiyah mengisi murid yang sama
vm.runInContext(`staffAsesmenBidang = 'HIJAIYAH'; renderAsesmenCandidates(true);`, sandbox);
elements.scoreHijaiyah.value = '40';
elements.scoreJilid.value = 'Tartili Jilid 3';
await sandbox.handleAsesmenSubmit({ preventDefault() {} });
assert.deepEqual(Object.keys(txWrites[txWrites.length - 1]).sort(), ['scoreCompleted', 'scoreHijaiyah', 'scoreJilid', 'totalScore']);
assert.equal(txServerDoc.totalScore, 100);
assert.equal(txServerDoc.scoreCompleted, false);

// 4) Penguji Wawancara menyelesaikan bidang terakhir -> scoreCompleted menjadi true
vm.runInContext(`staffAsesmenBidang = 'WAWANCARA'; renderAsesmenCandidates(true);`, sandbox);
elements.scoreKomitmen.value = 'Sangat Berkomitmen (Rutin Setiap Hari)';
elements.scoreKesepahaman.value = 'Sangat Sepaham & Mendukung Penuh';
elements.asesmenNotes.value = 'Orang tua siap mendampingi';
elements.asesmenRecommendation.value = 'Sangat Direkomendasikan';
await sandbox.handleAsesmenSubmit({ preventDefault() {} });
assert.deepEqual(Object.keys(txWrites[txWrites.length - 1]).sort(), ['asesmenNotes', 'recommendation', 'scoreCompleted', 'scoreKesepahaman', 'scoreKomitmen', 'totalScore']);
assert.equal(txServerDoc.scoreMotorik, 30);
assert.equal(txServerDoc.scoreBahasa, 30);
assert.equal(txServerDoc.scoreHijaiyah, 40);
assert.equal(txServerDoc.totalScore, 100);
assert.equal(txServerDoc.scoreCompleted, true);

// 4p. Update admin ringan pada pendaftar dengan total lampiran > 920 KB harus memakai partialFields agar tidak terkena error batas 1MB
const bigBlob = 'A'.repeat(335 * 1024);
vm.runInContext(`
    applicantsData = [{
        id: 'PMBM-2027-011',
        name: 'Asyifa Salsabila Wijaya',
        waveId: 'wave-1',
        waveName: 'Gelombang 1',
        paymentStatus: 'PENDING',
        finalStatus: 'MENUNGGU',
        kkFileBase64: ${JSON.stringify(bigBlob)},
        aktaFileBase64: ${JSON.stringify(bigBlob)},
        paymentFileUrl: ${JSON.stringify(bigBlob)}
    }];
    activeModalApplicantId = 'PMBM-2027-011';
`, sandbox);

await sandbox.window.updateApplicantFinalStatus('PMBM-2027-011', 'LULUS');
assert.equal(vm.runInContext('applicantsData[0].finalStatus', sandbox), 'LULUS');
assert.deepEqual(Object.keys(savedDocs[savedDocs.length - 1].data).sort(), ['finalStatus']);

await sandbox.window.updateApplicantWave('PMBM-2027-011', 'wave-2');
assert.equal(vm.runInContext('applicantsData[0].waveId', sandbox), 'wave-2');
assert.deepEqual(Object.keys(savedDocs[savedDocs.length - 1].data).sort(), ['waveId', 'waveName']);

await sandbox.adminVerifyPayment('PMBM-2027-011', true);
assert.equal(vm.runInContext('applicantsData[0].paymentStatus', sandbox), 'VERIFIED');
assert.deepEqual(Object.keys(savedDocs[savedDocs.length - 1].data).sort(), ['paymentRejected', 'paymentStatus']);

elements.inputScheduleDate = makeEl({ value: '2026-11-30' });
elements.inputScheduleTime = makeEl({ value: '09:00 - 10:30 WITA' });
elements.inputScheduleLoc = makeEl({ value: 'Aula Utama' });
await sandbox.saveScheduleFromModal();
assert.equal(vm.runInContext('applicantsData[0].scheduleDate', sandbox), '2026-11-30');
assert.deepEqual(Object.keys(savedDocs[savedDocs.length - 1].data).sort(), ['scheduleDate', 'scheduleLoc', 'scheduleTime']);

// 4q. Admin utama dapat melihat rincian nilai lengkap (Numerasi, Literasi, Hijaiyah, Wawancara) di kolom NILAI & modal rincian
elements.modalFormDetail = makeEl({ open: false, showModal() { this.open = true; }, close() { this.open = false; } });
elements.modalFormDetailTitle = makeEl();
elements.formDetailSubTitle = makeEl();
elements.formDetailStatusBadge = makeEl();
elements.formDetailContent = makeEl();

vm.runInContext(`
    applicantsData = [JSON.parse('${JSON.stringify(txServerDoc)}')];
    renderAdminTable();
`, sandbox);
assert.ok(elements.adminTableBody.innerHTML.includes('openScoreDetailModal(\'PMBM-2027-050\')'), 'Kolom Nilai harus bisa diklik untuk melihat rincian');
assert.ok(elements.adminTableBody.innerHTML.includes('Num:30 · Lit:30 · Hij:40 · Waw:✓'), 'Kolom Nilai harus menampilkan ringkasan per bidang');

sandbox.openScoreDetailModal('PMBM-2027-050');
assert.equal(elements.modalFormDetail.open, true);
assert.equal(elements.modalFormDetailTitle.innerText, 'Rincian Nilai & Wawancara');
for (const expected of [
    '30 / 30',
    '40 / 40',
    '100 / 100',
    'Tartili Jilid 3',
    'Sangat Berkomitmen (Rutin Setiap Hari)',
    'Sangat Sepaham &amp; Mendukung Penuh',
    'Orang tua siap mendampingi',
    'Sangat Direkomendasikan'
]) {
    assert.ok(elements.formDetailContent.innerHTML.includes(expected), `Modal rincian nilai harus memuat: ${expected}`);
}

sandbox.openFormDetailModal('PMBM-2027-050');
assert.equal(elements.modalFormDetailTitle.innerText, 'Detail Isian Formulir Murid');
assert.ok(elements.formDetailContent.innerHTML.includes('D. Hasil Asesmen & Wawancara'), 'Detail formulir harus ikut memuat bagian D hasil asesmen');

// 4r. Export Excel (.xlsx) per gelombang dan keseluruhan melalui menu popover
assert.ok(html.includes('popovertarget="exportXlsxPopover"'), 'Tombol Export harus membuka popover pilihan gelombang');
assert.ok(html.includes('id="exportXlsxPopover" popover="auto"'), 'Panel pilihan export gelombang harus memakai native popover="auto"');

elements.exportXlsxPopover = makeEl();
vm.runInContext(`
    wavesList = [
        { id: 'wave-1', name: 'Gelombang 1', startDate: '2026-08-01', endDate: '2026-11-02', totalQuota: 120, fee: 200000, status: 'OPEN' },
        { id: 'wave-2', name: 'Gelombang 2', startDate: '2026-11-23', endDate: '2027-04-12', totalQuota: 54, fee: 200000, status: 'OPEN' }
    ];
    applicantsData = [
        { id: 'PMBM-2027-061', name: 'Sari', waveId: 'wave-1', paymentStatus: 'VERIFIED', finalStatus: 'LULUS' },
        { id: 'PMBM-2027-062', name: 'Tama', waveId: 'wave-2', paymentStatus: 'VERIFIED', finalStatus: 'MENUNGGU' }
    ];
    renderExportWaveMenu();
`, sandbox);
assert.ok(elements.exportXlsxPopover.innerHTML.includes("exportDataToXLSX('ALL')"), 'Menu export harus memuat opsi Semua Gelombang');
assert.ok(elements.exportXlsxPopover.innerHTML.includes("exportDataToXLSX('wave-1')"), 'Menu export harus memuat opsi per gelombang (wave-1)');
assert.ok(elements.exportXlsxPopover.innerHTML.includes('Gelombang 1'), 'Menu export harus menampilkan nama gelombang');

sandbox.exportDataToXLSX('wave-1');
const wave1Xlsx = new TextDecoder().decode(lastBlob.parts[0]);
assert.ok(lastLinkAttrs.download.includes('PMBM_Data_Pendaftar_Gelombang_1_'), 'Nama file export per gelombang harus memuat nama gelombang');
assert.ok(wave1Xlsx.includes('Gelombang: Gelombang 1'), 'Header sheet export per gelombang harus mencantumkan nama gelombang');
assert.ok(wave1Xlsx.includes('PMBM-2027-061'), 'Export Gelombang 1 harus memuat pendaftar Gelombang 1');
assert.ok(!wave1Xlsx.includes('PMBM-2027-062'), 'Export Gelombang 1 tidak boleh memuat pendaftar Gelombang 2');

sandbox.exportDataToXLSX('ALL');
const allWavesXlsx = new TextDecoder().decode(lastBlob.parts[0]);
assert.ok(lastLinkAttrs.download.startsWith('PMBM_Data_Pendaftar_20'), 'Nama file export keseluruhan tetap standar');
assert.ok(allWavesXlsx.includes('PMBM-2027-061') && allWavesXlsx.includes('PMBM-2027-062'), 'Export keseluruhan harus memuat seluruh gelombang');

lastLinkAttrs.download = '';
sandbox.exportDataToXLSX('wave-kosong');
assert.equal(lastLinkAttrs.download, '', 'Gelombang tanpa pendaftar tidak boleh memicu unduhan');

// 4s. Status Keputusan Akhir: Mengundurkan Diri
elements.statReadyAssess = makeEl();
elements.adminTableBody = makeEl();
vm.runInContext(`
    applicantsData = [
        { id: 'PMBM-2027-071', name: 'Raka', waveId: 'wave-1', paymentStatus: 'VERIFIED', scheduleDate: '2026-11-30', finalStatus: 'MENGUNDURKAN DIRI' }
    ];
    loggedInUserId = 'PMBM-2027-071';
    renderAdminTable();
    updateUserViewState();
`, sandbox);
assert.ok(elements.adminTableBody.innerHTML.includes('<option value="MENGUNDURKAN DIRI"'), 'Dropdown Keputusan Akhir harus memuat opsi Mengundurkan Diri');
assert.equal(elements.statReadyAssess.innerText, 0, 'Pendaftar mengundurkan diri tidak boleh dihitung siap asesmen');
assert.ok(elements.userResultContent.innerHTML.includes('STATUS: MENGUNDURKAN DIRI'), 'Kartu hasil user harus menampilkan status mengundurkan diri');
assert.equal(elements.step5Subtext.innerText, 'Mengundurkan Diri');
assert.equal(sandbox.formatFinalStatusLabel('MENGUNDURKAN DIRI', 'en'), 'Withdrawn');

const withdrawnXlsx = new TextDecoder().decode(sandbox.buildApplicantsXlsxBytes(vm.runInContext('applicantsData', sandbox), xlsxWaves));
assert.ok(withdrawnXlsx.includes('Mengundurkan Diri'), 'Ekspor XLSX harus menampilkan label Mengundurkan Diri');

// 4t. Kartu Login Orang Tua di menu Aksi Admin (cetak & kirim WhatsApp)
elements.modalPrintCard = makeEl({ open: false, showModal() { this.open = true; }, close() { this.open = false; } });
elements.printableCardContent = makeEl();
vm.runInContext(`
    applicantsData = [
        { id: 'PMBM-2027-071', name: 'Raka Pratama', nik: '6371010101200099', ayah: 'Hendri', wa: '081234567899', waveId: 'wave-1', paymentStatus: 'VERIFIED', finalStatus: 'MENUNGGU' }
    ];
    renderAdminTable();
`, sandbox);
assert.ok(elements.adminTableBody.innerHTML.includes("printKartuLogin('PMBM-2027-071')"), 'Menu Aksi Admin harus memuat opsi Kartu Login Orang Tua');
assert.ok(elements.adminTableBody.innerHTML.includes('Kartu Login Orang Tua'), 'Menu Aksi Admin harus menampilkan label Kartu Login Orang Tua');

sandbox.printKartuLogin('PMBM-2027-071');
assert.equal(elements.modalPrintCard.open, true);
assert.ok(elements.printableCardContent.innerHTML.includes('KARTU AKUN & LOGIN PORTAL PMBM'), 'Kartu login harus menampilkan judul resmi');
assert.ok(elements.printableCardContent.innerHTML.includes('PMBM-2027-071'), 'Kartu login harus menampilkan No. Registrasi');
assert.ok(elements.printableCardContent.innerHTML.includes('081234567899'), 'Kartu login harus menampilkan No. WA sebagai kata sandi');
assert.ok(elements.printableCardContent.innerHTML.includes('https://wa.me/6281234567899?text='), 'Kartu login harus menyediakan tautan kirim WhatsApp ke nomor wali');

// 4u. Panel nama Kepala Madrasah di menu utama Admin + sinkron SKL
assert.ok(html.includes('id="adminPrincipalSection"'), 'Dashboard Admin harus menyediakan panel penandatangan SKL');
assert.ok(html.includes('id="inputPrincipalName"'), 'Panel Kepala Madrasah harus memuat input nama kepala sekolah');

elements.inputPrincipalTitle = makeEl({ value: 'Kepala MI Al-Irsyad Banjarmasin,' });
elements.inputPrincipalName = makeEl({ value: '' });
elements.inputPrincipalNip = makeEl({ value: 'NIP. 19850101 201001 1 001' });

const settingsCallsBeforeEmptyPrincipal = savedSettingsCalls;
const emptySave = await sandbox.savePrincipalSetting();
assert.equal(emptySave, false, 'Nama Kepala Sekolah kosong tidak boleh tersimpan');
assert.equal(savedSettingsCalls, settingsCallsBeforeEmptyPrincipal);

elements.inputPrincipalName.value = 'Ustadz Muhammad Ridho, S.Pd.I';
const okSave = await sandbox.savePrincipalSetting();
assert.equal(okSave, true);
assert.equal(savedSettingsCalls, settingsCallsBeforeEmptyPrincipal + 1);

sandbox.printSkl('PMBM-2027-071');
assert.ok(elements.printableCardContent.innerHTML.includes('Kepala MI Al-Irsyad Banjarmasin,'), 'SKL harus memakai jabatan dari panel Admin');
assert.ok(elements.printableCardContent.innerHTML.includes('Ustadz Muhammad Ridho, S.Pd.I'), 'SKL harus memakai nama Kepala Sekolah dari panel Admin');
assert.ok(elements.printableCardContent.innerHTML.includes('NIP. 19850101 201001 1 001'), 'SKL harus menampilkan NIP Kepala Sekolah');

elements.inputPrincipalNip.value = '';
elements.inputPrincipalReregNotes = makeEl({ value: '1. Daftar ulang <b>maksimal</b> 5 hari kerja.\n2. Bawa akta asli.' });
await sandbox.savePrincipalSetting();
sandbox.printSkl('PMBM-2027-071');
assert.ok(!elements.printableCardContent.innerHTML.includes('NIP. 19850101 201001 1 001'), 'Baris NIP harus disembunyikan jika dikosongkan');
assert.ok(elements.printableCardContent.innerHTML.includes('1. Daftar ulang &lt;b&gt;maksimal&lt;/b&gt; 5 hari kerja.'), 'SKL harus menampilkan catatan registrasi ulang yang diedit dan ter-escape');
assert.ok(elements.printableCardContent.innerHTML.includes('2. Bawa akta asli.'), 'SKL harus menampilkan poin catatan baris kedua');

// 4v. Tanggal pendaftaran & upload bukti pembayaran di tabel Admin
assert.ok(sandbox.formatTimestampShort('2026-11-12T02:15:00.000Z').includes('2026'), 'formatTimestampShort harus memformat ISO timestamp valid');
assert.equal(sandbox.formatTimestampShort(null), '-', 'formatTimestampShort harus mengembalikan - untuk input kosong');
assert.equal(sandbox.formatTimestampShort('bukan-tanggal'), 'bukan-tanggal', 'formatTimestampShort harus fallback ke string asli untuk input non-ISO');

vm.runInContext(`
    applicantsData = [
        { id: 'PMBM-2027-081', name: 'Nadia Putri', nik: '6371010101200081', ayah: 'Budi', wa: '081200000081', waveId: 'wave-1', registeredAt: '2026-11-12T02:15:00.000Z', paymentStatus: 'PENDING', paymentTime: '13/11/2026, 09.15', finalStatus: 'MENUNGGU' },
        { id: 'PMBM-2027-082', name: 'Zaki Rahman', nik: '6371010101200082', ayah: 'Siti', wa: '081200000082', waveId: 'wave-1', registeredAt: null, paymentStatus: 'UNPAID', paymentTime: null, finalStatus: 'MENUNGGU' }
    ];
    renderAdminTable();
`, sandbox);
assert.ok(/Daftar:.*2026/.test(elements.adminTableBody.innerHTML), 'Tabel Admin harus menampilkan tanggal Daftar dengan tahun 2026');
assert.ok(elements.adminTableBody.innerHTML.includes('Daftar: -'), 'Tabel Admin harus menampilkan Daftar: - jika registeredAt kosong');
assert.equal((elements.adminTableBody.innerHTML.match(/Upload: 13\/11\/2026, 09\.15/g) || []).length, 1, 'Tanggal Upload bukti bayar harus muncul tepat 1 kali');

sandbox.applyLanguage('en');
sandbox.renderAdminTable();
assert.ok(/Registered:.*2026/.test(elements.adminTableBody.innerHTML), 'Label tanggal daftar mode EN harus berubah ke Registered:');
assert.ok(elements.adminTableBody.innerHTML.includes('Uploaded: 13/11/2026, 09.15'), 'Label tanggal upload mode EN harus berubah ke Uploaded:');
sandbox.applyLanguage('id');

// 4w. Header user details tetap tersembunyi di layar HP (< lg) saat login agar navbar tidak terpotong
elements.headerUserDetails = makeEl({ classList: makeClassList(['text-right', 'hidden']) });
elements.activeUserLabel = makeEl();
elements.activeRoleLabel = makeEl();
elements.userAvatar = makeEl();
elements.logoutBtn = makeEl({ classList: makeClassList(['hidden']) });

vm.runInContext(`currentRole = 'LOGIN'; syncHeaderSessionLabels();`, sandbox);
assert.equal(elements.headerUserDetails.classList.contains('hidden'), true, 'Header user details harus hidden saat LOGIN');
assert.equal(elements.headerUserDetails.classList.contains('lg:block'), false, 'Header user details tidak boleh lg:block saat LOGIN');
assert.equal(elements.logoutBtn.classList.contains('hidden'), true, 'Tombol logout harus hidden saat LOGIN');

vm.runInContext(`currentRole = 'ADMIN'; syncHeaderSessionLabels();`, sandbox);
assert.equal(elements.headerUserDetails.classList.contains('hidden'), true, 'Header user details harus tetap hidden di HP saat ADMIN login');
assert.equal(elements.headerUserDetails.classList.contains('lg:block'), true, 'Header user details harus lg:block di desktop saat ADMIN login');
assert.equal(elements.logoutBtn.classList.contains('hidden'), false, 'Tombol logout harus tampil saat ADMIN login');

console.log('ALL_PMBM_TESTS_PASSED');
