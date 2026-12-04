# WA Poll to Excel

Aplikasi web untuk menghubungkan WhatsApp Web via QR Code, melakukan polling chat/grup secara berkala, menyimpan data vote ke SQLite, dan menyusun serta men-generate file Excel (`.xlsx`) secara otomatis.

## Alur Sistem
1. User membuka website (`http://localhost:3000`).
2. Website menampilkan QR Code WhatsApp secara real-time (SSE).
3. User scan QR Code menggunakan WhatsApp di HP (*Perangkat Tertaut*).
4. Sistem terhubung ke akun WhatsApp melalui session Baileys (WhatsApp Web) yang tersimpan di `data/wa-auth/`.
5. Backend menangkap pesan Polling WhatsApp (real-time + history sync) dan menjalankan **polling berkala** (default setiap 15 detik, bisa diubah di UI) untuk sinkronisasi grup, kontak/LID, dan antrean vote tertunda.
6. Pesan & vote disimpan ke database SQLite (`data/wa-poll.db`) dan diproses (ekstraksi nama pembeli, nomor HP, opsi + Qty, serta waktu vote).
7. File Excel otomatis di-generate ke `data/exports/latest-polling-wa.xlsx` dan bisa langsung diunduh lewat tombol **Download Excel (.xlsx)**.

## Format Output Excel
**Sheet 1 (`Hasil Polling WA`):**
- `No`
- `Client` (Nama Grup / Polling — dapat diubah per polling dari dashboard)
- `Nama Polling`
- `Nama Pembeli`
- `No HP Pembeli` (format teks agar tidak berubah menjadi notasi ilmiah di Excel)
- `Opsi yang Dipilih beserta Qty` (contoh: `Nasi Ayam Geprek (Qty: 2)`)
- `Qty` (otomatis terdeteksi dari pola `x2`, `2x`, `(2)`, `2 pcs`, `qty: 2`, atau default `1`)
- `Waktu Vote (Hari & Jam)` (format Indonesia, contoh: `Jumat, 04 Des 2026, 08:15:22 WIB`)
- `Jam`

**Sheet 2 (`Rekap per Opsi`):**
- Ringkasan total pembeli & total Qty per Client, Nama Polling, dan Opsi.

## Menjalankan Aplikasi

### Cara Cepat (1-Klik — Auto Download Node.js & Install Dependensi)
- **Windows:** klik 2x file `start-wa-poll.bat`
- **Linux / macOS:** jalankan `./start-wa-poll.sh`

Script akan otomatis mengecek/mengunduh **Node.js v22 LTS portable** (jika belum terpasang atau versi < 22), memasang seluruh dependensi (`npm install`), menjalankan server, dan membuka browser ke `http://localhost:3000`.

### Cara Manual via Terminal
```bash
cd /home/rizky/Documents/wa-poll-excel
npm start
```

Buka browser di: `http://localhost:3000`

Untuk mengubah port (opsional):
```bash
PORT=4000 npm start
```

## Menjalankan Unit & Integration Test
```bash
npm test
```
