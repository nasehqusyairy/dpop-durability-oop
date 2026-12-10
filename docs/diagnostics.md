# CLI diagnostik

Perintah ini hanya untuk inspeksi dan validasi run; eksekusi matriks penelitian dimiliki oleh kelas treatment T1–T5.

```bash
npm run commands -- validate
npm run commands -- matrix --config configs/confirmatory/primary-rq1-rq2-frozen.json
npm run commands -- status
npm run commands -- resume --run RUN_ID
npm run commands -- export --run RUN_ID
npm run commands -- validate-dataset --run RUN_ID
```

Tidak ada subperintah `run` pada CLI diagnostik. Gunakan `npm run run-all` untuk alur penelitian lengkap setelah preflight dan konfirmasi Y/n.
